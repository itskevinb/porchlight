import { useEffect, useState } from "react";
import { ignoreSuggestions, useData } from "../api";
import { BackButton } from "../components/Nav";
import { Group, Row } from "../components/SettingsUi";
import { clock, countOf, dayLabel } from "../format";
import { goBack } from "../router";
import { useAction } from "../useAction";

// One ignore-area suggestion (admins): the spot Claude keeps hushing, drawn on the latest frame, and the two ways out.

export function IgnoreSuggestionPage({ id }: { id: string }) {
  const list = useData("ignoreSuggestions", ignoreSuggestions.list, 60_000);
  const s = list.data?.find((x) => x.id === id);
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run: act } = useAction();
  useEffect(() => void (document.title = "Ignore suggestion · Porchlight"), []);

  const run = (fn: () => Promise<unknown>, done: string) =>
    act(async () => {
      await fn();
      setNote(done);
      list.reload();
    });

  const when = (t: number) => `${dayLabel(t)} ${clock(t)}`;

  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Settings" onClick={() => goBack("/settings")} />
        <div className="bar-title center">
          <div className="title">{s?.cameraName ?? "Ignore suggestion"}</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>
      {error && <p className="settings-banner error" role="alert">{error}</p>}
      {note && <p className="settings-banner">{note}</p>}
      {!s && <p className="hint settings-loading">{list.error ? `Can't load it: ${list.error}` : list.data ? "This suggestion is gone." : "Loading…"}</p>}
      {s && (
        <>
          <Group footer={s.sample.description ? `Claude, last time: "${s.sample.description}"` : undefined}>
            <Row label={`${s.count} false ${countOf(s.label, s.count)} in this spot`} detail={`${when(s.first)} to ${when(s.last)}`} />
          </Group>
          <figure className="suggest-frame">
            <div className="suggest-frame-box">
              {s.sample.snapshot ? <img src={ignoreSuggestions.frame(s.id)} alt="The latest false detection" /> : <div className="suggest-frame-empty" />}
              <svg viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
                <rect
                  x={s.box[0]}
                  y={s.box[1]}
                  width={s.box[2] - s.box[0]}
                  height={s.box[3] - s.box[1]}
                  fill="rgba(154,163,173,0.35)"
                  stroke="#d5dae0"
                  strokeWidth={0.004}
                  strokeDasharray="0.012 0.008"
                />
              </svg>
            </div>
            <figcaption className="small muted">Grey = the suggested ignore area. The orange outline is what the detector saw.</figcaption>
          </figure>
          {s.status === "pending" ? (
            <Group
              title="What to do"
              footer="An ignore area drops anything mostly inside it before Claude is asked, so these stop. Someone walking through still counts. You can resize or remove it later on the camera's Zones page."
            >
              <Row label="Add ignore area" tone="accent" disabled={busy} onClick={() => run(() => ignoreSuggestions.add(s.id), "Added. The detector picks it up within a few seconds.")} />
              <Row label="Leave it" disabled={busy} onClick={() => run(() => ignoreSuggestions.dismiss(s.id), "Left alone. This spot won't be suggested again for 30 days.")} />
            </Group>
          ) : (
            <Group footer={s.decided ? `${s.status === "added" ? "Added" : "Left alone"} by ${s.by ?? "an admin"}, ${when(s.decided)}.` : undefined}>
              <Row label={s.status === "added" ? "Added as an ignore area" : "Left alone"} />
            </Group>
          )}
          <Group>
            <Row label="Open zones" href={`/camera/${encodeURIComponent(s.camera)}/zones`} />
          </Group>
        </>
      )}
    </div>
  );
}
