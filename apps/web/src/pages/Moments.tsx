import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useAuth } from "../auth";
import { api, searchMoments, similarMoments, useData, type Moment } from "../api";
import { Icon } from "../components/Icon";
import { MomentCard } from "../components/MomentCard";
import { countOf, duration, groupMoments, isKind, type Kind } from "../format";
import { useQuery } from "../router";
import { houseZone } from "../zone";
import { registerReset } from "../reset";
import { usePagedMoments } from "../usePagedMoments";

const FILTERS: [Kind, string][] = [
  ["all", "All"],
  ["people", "People"],
  ["animals", "Animals"],
  ["vehicles", "Vehicles"],
  ["packages", "Packages"],
  ["alarms", "Alarms"],
  ["hushed", "Hushed"],
];

// A search by words, or "more like this" from a moment (like = that moment's id; q is then empty).
type Search =
  | { kind: "off" }
  | { kind: "busy"; q: string; like?: string }
  | { kind: "done"; q: string; like?: string; moments: Moment[] }
  | { kind: "error"; q: string; like?: string; message: string };

// Opened from a Now-page chip: /moments?label=person&since=… lists exactly what that chip counted.
type Picked = { label: string; since: number };

function readPicked(): Picked | null {
  const p = new URLSearchParams(location.search);
  const label = p.get("label");
  const since = Number(p.get("since"));
  return label && since > 0 ? { label, since } : null;
}

// The last search survives opening a moment and coming back.
let lastSearch: Search = { kind: "off" };
registerReset(() => {
  lastSearch = { kind: "off" };
});

export function MomentsPage() {
  const [search, setSearch] = useState<Search>(lastSearch);
  const [text, setText] = useState(search.kind === "off" ? "" : search.q);
  useEffect(() => {
    if (search.kind !== "busy") lastSearch = search;
  }, [search]);
  // Each search or "More like this" lookup gets a number; Clear and newer lookups bump it, so a late answer is dropped.
  const seq = useRef(0);

  async function runSearch(e?: FormEvent) {
    e?.preventDefault();
    const q = text.trim();
    if (q.length < 2 || search.kind === "busy") return;
    (document.activeElement as HTMLElement | null)?.blur();
    setSearch({ kind: "busy", q });
    const n = ++seq.current;
    try {
      const moments = await searchMoments(q);
      if (n === seq.current) setSearch({ kind: "done", q, moments });
    } catch (err) {
      if (n === seq.current) setSearch({ kind: "error", q, message: err instanceof Error ? err.message : String(err) });
    }
  }

  function clearSearch() {
    seq.current++;
    setText("");
    setSearch({ kind: "off" });
    if (new URLSearchParams(location.search).has("like")) history.replaceState(history.state, "", "/moments");
  }

  // Opened from a moment's "More like this": /moments?like=<moment id>
  const likeQuery = useQuery();
  useEffect(() => {
    const like = new URLSearchParams(likeQuery).get("like");
    if (!like || (search.kind !== "off" && search.like === like)) return;
    setText("");
    setSearch({ kind: "busy", q: "", like });
    const n = ++seq.current;
    similarMoments(like).then(
      (moments) => n === seq.current && setSearch({ kind: "done", q: "", like, moments }),
      (err: Error) => n === seq.current && setSearch({ kind: "error", q: "", like, message: err.message }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [likeQuery]);

  const [picked, setPicked] = useState<Picked | null>(readPicked);
  const query = useQuery();
  useEffect(() => setPicked(readPicked()), [query]);
  // The server picks exactly what the chip counted (same rule as its summary).
  const pickedData = useData(
    picked ? `moments:picked:${picked.label}:${picked.since}` : null,
    () => api.moments({ after: picked!.since, label: picked!.label, limit: 2000 }),
    30_000,
  );

  function clearPicked() {
    setPicked(null);
    history.replaceState(history.state, "", "/moments");
  }

  const [filter, setFilter] = useState<Kind>("all");
  // Recognised people (face recognition) as extra filters, from the history: a person's moments back up to a year.
  const facets = useData("history:facets", () => api.facets(400), 5 * 60_000);
  const people = facets.data?.people ?? [];
  const [who, setWho] = useState<string | null>(null);
  const whoData = useData(who ? `history:person:${who}` : null, () => api.history({ person: who!, limit: 300 }), 60_000);
  const paged = usePagedMoments();
  const { hasMore, olderState, loadOlder } = paged;
  const moments = picked ? (pickedData.data ?? []) : who ? (whoData.data ?? []) : paged.moments;
  const loading = picked ? !pickedData.data && !pickedData.error : who ? !whoData.data && !whoData.error : paged.loading;
  const error = picked ? (pickedData.data ? null : pickedData.error) : who ? (whoData.data ? null : whoData.error) : paged.error;
  const [marking, setMarking] = useState<"idle" | "busy" | "error">("idle");

  const auth = useAuth();
  const admin = auth.kind === "in" && auth.me.admin;
  // Select mode (admins): tick moments, then delete them with their video and pictures.
  const [selecting, setSelecting] = useState(false);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState<"idle" | "confirm" | "busy">("idle");
  const [deleteNote, setDeleteNote] = useState<string | null>(null);

  const shown = picked || who ? moments : moments.filter((m) => isKind(m, filter));
  // grouped again only when the list, the house zone or the minute changes (Today / Yesterday move at midnight)
  const minute = Math.floor(Date.now() / 60_000);
  const zone = houseZone();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const groups = useMemo(() => groupMoments(shown), [moments, filter, picked, who, minute, zone]);
  const listed = search.kind === "done" ? search.moments : shown;
  const unseen = listed.filter((m) => !m.reviewed).map((m) => m.id); // what's on screen: search results while shown (WEB-28)

  async function markAllSeen() {
    setMarking("busy");
    try {
      await api.markReviewed(unseen);
      paged.markSeen(unseen);
      const set = new Set(unseen);
      const seen = (d: Moment[]) => d.map((m) => (set.has(m.id) ? { ...m, reviewed: true } : m));
      pickedData.setData((d) => d && seen(d));
      setSearch((x) => (x.kind === "done" ? { ...x, moments: seen(x.moments) } : x));
      setMarking("idle");
    } catch {
      setMarking("error");
    }
  }

  // ticks belong to what's listed: changing the filter, person, chip or search starts over
  useEffect(() => setChosen(new Set()), [filter, who, picked, search.kind]);

  const deletable = listed.filter((m) => m.end !== null);
  const stopSelecting = () => (setSelecting(false), setChosen(new Set()), setDeleting("idle"));
  const toggle = (id: string) =>
    setChosen((c) => {
      const n = new Set(c);
      if (!n.delete(id)) n.add(id);
      return n;
    });
  const selectFor = (m: Moment) => (selecting ? { checked: chosen.has(m.id), disabled: m.end === null, toggle: () => toggle(m.id) } : undefined);

  async function deleteChosen() {
    setDeleting("busy");
    setDeleteNote(null);
    try {
      const r = await api.deleteMoments([...chosen]);
      paged.remove(r.deleted);
      const gone = new Set(r.deleted);
      const keep = (d: Moment[] | undefined) => d?.filter((m) => !gone.has(m.id));
      pickedData.setData(keep);
      whoData.setData(keep);
      setSearch((x) => (x.kind === "done" ? { ...x, moments: x.moments.filter((m) => !gone.has(m.id)) } : x));
      stopSelecting();
      const skipped = r.skipped.length ? ` ${r.skipped.length} couldn't be (still happening or already gone).` : "";
      setDeleteNote(`Deleted ${r.deleted.length} ${r.deleted.length === 1 ? "moment" : "moments"} and ${r.deleted.length === 1 ? "its" : "their"} video.${skipped}`);
    } catch (e) {
      setDeleting("confirm");
      setDeleteNote(`Couldn't delete: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return (
    <div className={selecting ? "page selecting-page" : "page"}>
      <header className="moments-header">
        <div className="row-between">
          <h1>Moments</h1>
          <span className="moments-header-actions">
          {admin && listed.length > 0 && (
            <button type="button" className="ghost-button" onClick={() => (selecting ? stopSelecting() : (setSelecting(true), setDeleteNote(null)))}>
              {selecting ? "Cancel" : "Select"}
            </button>
          )}
          {!selecting && (
          <button type="button" className="ghost-button" onClick={markAllSeen} disabled={unseen.length === 0 || marking === "busy"}>
            {marking === "busy"
              ? "Marking…"
              : marking === "error"
                ? "Failed. Retry"
                : unseen.length
                  ? `Mark ${unseen.length} seen`
                  : "All seen"}
          </button>
          )}
          </span>
        </div>
        {deleteNote && <p className="hint delete-note" role="status">{deleteNote}</p>}
        <form className="ask-box ask-form" onSubmit={runSearch} role="search">
          <Icon name="search" size={18} color="var(--info)" />
          <input
            type="search"
            enterKeyHint="search"
            maxLength={200}
            placeholder={search.kind !== "off" && search.like ? "More like that moment" : "Find: white pickup, man with a box…"}
            aria-label="Find in the last week"
            value={text}
            onChange={(e) => (e.target.value ? setText(e.target.value) : clearSearch())}
          />
          {search.kind !== "off" && (
            <button type="button" className="ghost-button" onClick={clearSearch}>
              Clear
            </button>
          )}
        </form>
        {search.kind === "off" && picked && (
          <div className="picked">
            <span>
              <b>{moments.length}</b>{" "}
              {picked.label === "hushed" ? "hushed" : countOf(picked.label, moments.length)}{" "}
              <span className="muted">in the last {duration(Date.now() / 1000 - picked.since)}</span>
            </span>
            <button type="button" className="ghost-button" onClick={clearPicked}>
              Show all
            </button>
          </div>
        )}
        {search.kind === "off" && !picked && (
          <div className="filters" role="group" aria-label="Filter">
            {FILTERS.map(([k, label]) => (
              <button key={k} type="button" className="filter" aria-pressed={!who && filter === k} onClick={() => (setWho(null), setFilter(k))}>
                {label}
              </button>
            ))}
            {people.map((p) => (
              <button key={p.name} type="button" className="filter filter-person" aria-pressed={who === p.name} onClick={() => setWho(who === p.name ? null : p.name)}>
                {p.name}
              </button>
            ))}
          </div>
        )}
      </header>

      {search.kind !== "off" ? (
        <section className="moment-list" aria-label="Search results" aria-live="polite">
          {search.kind === "busy" && <p className="hint">{search.like ? "Looking through two weeks…" : "Looking through the week…"}</p>}
          {search.kind === "error" && <p className="hint error-text">Can't search: {search.message}</p>}
          {search.kind === "done" && search.moments.length === 0 && <p className="hint">{search.like ? "Nothing else looks like it in the last two weeks." : "Nothing like that this week."}</p>}
          {search.kind === "done" && search.moments.length > 0 && (
            <p className="hint">{search.like ? "Moments that look most like that one, best first (two weeks). " : "Best matches first, by how the picture looks. "}Searched in the house; nothing is sent out.</p>
          )}
          {search.kind === "done" && search.moments.map((m) => <MomentCard key={m.id} m={m} withDay select={selectFor(m)} />)}
        </section>
      ) : (
        <section className="moment-list" aria-label="Moments list">
          {loading && <p className="hint">Loading…</p>}
          {error && <p className="hint error-text">Can't load moments: {error}</p>}
          {!loading && !error && shown.length === 0 && (
            <p className="hint">{who ? `No moments with ${who} yet.` : picked || filter !== "all" ? "None of these lately." : "Nothing has happened yet."}</p>
          )}
          {groups.map((g) => (
            <div key={g.label} className="group">
              <h2 className="group-label">{g.label}</h2>
              {g.items.map((m) => (
                <MomentCard key={m.id} m={m} select={selectFor(m)} />
              ))}
            </div>
          ))}
          {who && shown.length > 0 && <p className="hint">Every moment Porchlight recognised {who} in, newest first. Video is kept a few days; the record stays.</p>}
          {hasMore && !picked && !who && (
            <button type="button" className="more-button" onClick={loadOlder} disabled={olderState === "loading"}>
              {olderState === "loading" ? "Loading…" : olderState === "error" ? "Couldn't load. Try again" : "Show earlier"}
            </button>
          )}
        </section>
      )}

      {selecting && (
        <div className="select-bar" role="toolbar" aria-label="Selected moments">
          <button
            type="button"
            className="ghost-button"
            onClick={() => setChosen(chosen.size === deletable.length ? new Set() : new Set(deletable.map((m) => m.id)))}
            disabled={deletable.length === 0 || deleting === "busy"}
          >
            {chosen.size === deletable.length && deletable.length > 0 ? "Select none" : `Select all ${deletable.length}`}
          </button>
          {deleting === "idle" ? (
            <button type="button" className="danger-button" disabled={chosen.size === 0} onClick={() => setDeleting("confirm")}>
              <Icon name="trash" size={18} /> Delete {chosen.size || ""}
            </button>
          ) : (
            <button type="button" className="danger-button strong" disabled={deleting === "busy"} onClick={deleteChosen}>
              {deleting === "busy" ? "Deleting…" : `Delete ${chosen.size} and ${chosen.size === 1 ? "its" : "their"} video for good`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
