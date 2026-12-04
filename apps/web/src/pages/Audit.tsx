import { useEffect, useState } from "react";
import { useCameras } from "../api";
import { people, useAuth, type Person } from "../auth";
import { BackButton } from "../components/Nav";
import { Group, Row } from "../components/SettingsUi";
import { http } from "../http";
import { goBack } from "../router";
import { describe, houseTime, KIND_FILTERS, type AuditEvent } from "../audit";

// Audit log (admins; apps/server/src/audit.ts): who signed in, watched which camera or clip, changed settings or
// zones, and made or stopped share links. Newest first, filtered by person and kind, in the house's time zone.

export function AuditPage() {
  const auth = useAuth();
  const me = auth.kind === "in" ? auth.me : null;
  const cameras = useCameras();
  const [list, setList] = useState<Person[]>([]);
  const [tz, setTz] = useState<string | undefined>(undefined);
  const [who, setWho] = useState("");
  const [kind, setKind] = useState("all");
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Audit log · Settings";
    people.list().then(setList, () => setList([]));
    http<{ timeZone: string }>("/api/setup/site").then((s) => setTz(s.timeZone), () => setTz(undefined));
  }, []);

  async function load(before: number | null) {
    setBusy(true);
    setError(null);
    const q = new URLSearchParams({ limit: "100" });
    if (before !== null) q.set("before", String(before));
    if (who) q.set("user", who);
    const kinds = KIND_FILTERS.find((k) => k.id === kind)?.kinds ?? [];
    if (kinds.length) q.set("kind", kinds.join(","));
    try {
      const r = await http<{ events: AuditEvent[]; next: number | null }>(`/api/audit?${q}`);
      setEvents((old) => (before === null ? r.events : [...(old ?? []), ...r.events]));
      setNext(r.next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    setEvents(null);
    void load(null);
  }, [who, kind]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!me?.admin) return null;
  const camName = (id: string) => cameras.find((c) => c.id === id)?.name ?? id;
  const display = (u: AuditEvent["user"]) => (u ? (list.find((p) => p.id === u.id)?.display ?? u.name) : "Someone");
  const twelve = me.clock === "12";

  // by day, newest first
  const days: { day: string; items: AuditEvent[] }[] = [];
  for (const e of events ?? []) {
    const { day } = houseTime(e.at, tz, twelve);
    if (days[days.length - 1]?.day !== day) days.push({ day, items: [] });
    days[days.length - 1].items.push(e);
  }

  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Settings" onClick={() => goBack("/settings")} />
        <div className="bar-title center">
          <div className="title">Audit log</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>
      {error && <p className="settings-banner error" role="alert">{error}</p>}

      <Group footer={`Kept 90 days unless the config says otherwise. Times are the house's${tz ? ` (${tz.replace(/_/g, " ")})` : ""}. Passwords, codes, links and camera logins are never written here.`}>
        <label className="row row-tap">
          <span className="row-text">
            <span className="row-label">Person</span>
          </span>
          <select className="row-select" value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="">Everyone</option>
            {list.map((p) => (
              <option key={p.id} value={p.id}>{p.display}</option>
            ))}
          </select>
        </label>
        <label className="row row-tap">
          <span className="row-text">
            <span className="row-label">Show</span>
          </span>
          <select className="row-select" value={kind} onChange={(e) => setKind(e.target.value)}>
            {KIND_FILTERS.map((k) => (
              <option key={k.id} value={k.id}>{k.label}</option>
            ))}
          </select>
        </label>
      </Group>

      {events === null && !error && <p className="hint settings-loading">Loading…</p>}
      {events !== null && events.length === 0 && next === null && <p className="hint settings-loading">Nothing yet.</p>}

      {days.map((g) => (
        <Group key={g.day} title={g.day}>
          {g.items.map((e, i) => {
            const { time } = houseTime(e.at, tz, twelve);
            const line = [display(e.user), e.detail && e.kind !== "watch_live" ? e.detail : null, e.ip].filter(Boolean).join(" · ");
            return (
              <Row
                key={`${e.at}-${i}`}
                label={<span className={e.kind === "signin_failed" ? "danger" : undefined}>{describe(e, camName)}</span>}
                detail={line}
                value={time}
                href={e.momentId && (e.kind === "watch_clip" || e.kind.startsWith("share_")) ? `/moments/${encodeURIComponent(e.momentId)}` : undefined}
              />
            );
          })}
        </Group>
      ))}

      {next !== null && (
        <Group>
          <Row label={busy ? "Loading…" : events?.length ? "Load more" : "Look further back"} tone="accent" disabled={busy} onClick={() => void load(next)} />
        </Group>
      )}
    </div>
  );
}
