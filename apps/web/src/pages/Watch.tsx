import { useEffect, useRef, useState } from "react";
import { useCameras, watches, type Watch, type WatchLevel, type WatchPreview, type WatchWhen } from "../api";
import { BackButton } from "../components/Nav";
import { MomentCard } from "../components/MomentCard";
import { CameraChoice, CheckRow, Group, Row, Switch } from "../components/SettingsUi";
import { goBack, navigate } from "../router";
import { useAction } from "../useAction";

// One alert described in words: what to watch for, where, how strict, when. While typing, a preview shows how often
// each level would have gone off in the last 14 days and the moments it would have caught.

const LEVELS: [WatchLevel, string, string][] = [
  ["strict", "Strict", "Only very close look-alikes"],
  ["normal", "Normal", "Balanced"],
  ["loose", "Loose", "Catches more, misses more"],
];
const WHENS: [WatchWhen, string][] = [
  ["always", "Always"],
  ["away", "When I'm away"],
  ["nobody", "When nobody's home"],
];
const EXAMPLES = ["a person carrying a box", "a white pickup truck", "a person with a dog on a leash", "a child on a bicycle"];

export function WatchPage({ id }: { id: string }) {
  const isNew = id === "new";
  const cameras = useCameras();
  const [loaded, setLoaded] = useState<Watch | null>(null);
  const [text, setText] = useState("");
  const [cams, setCams] = useState<string[] | null>(null); // null = all
  const [level, setLevel] = useState<WatchLevel>("normal");
  const [when, setWhen] = useState<WatchWhen>("always");
  const [preview, setPreview] = useState<WatchPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const { busy, error, setError, run: act } = useAction();
  const seq = useRef(0);

  useEffect(() => {
    document.title = `${isNew ? "New alert" : "Alert"} · Porchlight`;
    if (isNew) return;
    watches.list().then((r) => {
      const w = r.watches.find((x) => x.id === id) ?? null;
      setLoaded(w);
      if (w) {
        setText(w.text);
        setCams(w.cameras.length ? w.cameras : null);
        setLevel(w.level);
        setWhen(w.when);
      }
    }, (e: Error) => setError(e.message));
  }, [id, isNew]);

  // Preview as the words, cameras or level change (debounced; only the newest answer is shown).
  const q = text.trim();
  const camKey = (cams ?? []).join(",");
  useEffect(() => {
    if (q.length < 3) {
      seq.current++; // an answer for the longer text still on its way is dropped (WEB-13)
      setPreview(null);
      setPreviewing(false);
      return;
    }
    const n = ++seq.current;
    setPreviewing(true);
    const t = setTimeout(() => {
      watches.preview(q, cams ?? [], level).then(
        (p) => n === seq.current && (setPreview(p), setError(null)),
        (e: Error) => n === seq.current && setError(`Preview: ${e.message}`),
      ).finally(() => n === seq.current && setPreviewing(false));
    }, 600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, camKey, level]);

  const noCameras = cams !== null && cams.length === 0;
  const dirty = isNew || !loaded || q !== loaded.text || JSON.stringify(cams ?? []) !== JSON.stringify(loaded.cameras) || level !== loaded.level || when !== loaded.when;

  const run = (fn: () => Promise<unknown>) => act(fn).finally(() => setConfirm(false));

  const count = (l: WatchLevel) => {
    if (!preview) return previewing ? "…" : undefined;
    const n = preview.counts[l];
    return `${n}${preview.capped && l !== "strict" ? "+" : ""} in ${preview.days} days`;
  };
  const chosen = cams ?? cameras.map((c) => c.id);
  const confirmedNote = !preview
    ? null
    : preview.confirmed.length === 0
      ? "Matched by the look alone, inside the house: no picture is sent anywhere."
      : preview.confirmed.length >= chosen.length
        ? "Counts are before Claude's check: Claude looks at each match before telling you and drops the ones that don't fit."
        : `On ${names(preview.confirmed)}, Claude looks at each match before telling you. The other cameras alert on the look alone (their pictures never leave the house).`;
  function names(ids: string[]) {
    return ids.map((i) => cameras.find((c) => c.id === i)?.name ?? i).join(", ");
  }

  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Settings" onClick={() => goBack("/settings")} />
        <div className="bar-title center">
          <div className="title">{isNew ? "New alert" : "Alert"}</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>

      {error && <p className="settings-banner error" role="alert">{error}</p>}

      {!isNew && !loaded && !error && <p className="hint settings-loading">Loading…</p>}

      {(isNew || loaded) && (
        <>
          {!isNew && loaded && (
            <Group>
              <Row
                label="On"
                control={<Switch label="Alert on" checked={loaded.on} disabled={busy} onChange={(on) => run(async () => setLoaded(await watches.update(id, { on })))} />}
              />
            </Group>
          )}

          <Group title="Tell me when a camera sees" footer={q.length < 3 ? `Describe how it looks, like "${EXAMPLES[0]}" or "${EXAMPLES[1]}".` : undefined}>
            <label className="row row-field">
              <input
                value={text}
                maxLength={100}
                placeholder={EXAMPLES[2]}
                autoFocus={isNew}
                enterKeyHint="done"
                aria-label="What to watch for"
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
              />
            </label>
          </Group>

          <Group title="How close a match" footer={confirmedNote}>
            {LEVELS.map(([l, label, detail]) => (
              <CheckRow key={l} label={label} detail={count(l) ? `${count(l)} · ${detail}` : detail} checked={level === l} onChange={() => setLevel(l)} />
            ))}
          </Group>

          <Group title="Cameras" footer={noCameras ? "Pick at least one camera." : undefined}>
            <CameraChoice value={cams} onChange={setCams} cameras={cameras} allLabel="All my cameras" />
          </Group>

          <Group title="When" footer="Your quiet hours apply. Works on its own, whatever each camera's alert setting is.">
            {WHENS.map(([w, label]) => (
              <CheckRow key={w} label={label} checked={when === w} onChange={() => setWhen(w)} />
            ))}
          </Group>

          {dirty && (
            <div className="settings-actions">
              <button
                type="button"
                className="primary-button settings-primary"
                disabled={busy || q.length < 2 || noCameras}
                onClick={() =>
                  run(async () => {
                    const body = { text: q, cameras: cams ?? [], level, when };
                    if (isNew) await watches.add({ ...body, on: true });
                    else setLoaded(await watches.update(id, body));
                    navigate("/settings", { replace: true });
                  })
                }
              >
                {busy ? "Saving…" : isNew ? "Add alert" : "Save changes"}
              </button>
            </div>
          )}

          {!isNew && loaded && (
            <Group>
              {confirm ? (
                <Row label="Delete this alert for good" tone="danger" disabled={busy} onClick={() => run(async () => {
                  await watches.remove(id);
                  navigate("/settings", { replace: true });
                })} />
              ) : (
                <Row label="Delete alert" tone="danger" onClick={() => setConfirm(true)} />
              )}
            </Group>
          )}

          {preview && (
            <section className="moment-list watch-preview" aria-label="What it would have caught" aria-live="polite">
              <h2 className="group-title">{preview.moments.length ? `Would have caught (${LEVELS.find((x) => x[0] === level)![1].toLowerCase()})` : "Nothing in the last 14 days at this level"}</h2>
              {preview.moments.map((m) => (
                <MomentCard key={m.id} m={m} withDay />
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}
