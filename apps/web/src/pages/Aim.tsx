import { useEffect, useState } from "react";
import { aim, useData, type AimCamera } from "../api";
import { BackButton } from "../components/Nav";
import { Group, Row } from "../components/SettingsUi";
import { clock, dayLabel, duration } from "../format";
import { goBack } from "../router";
import { useAction } from "../useAction";

// One camera's aim (admins): what the zones were drawn on vs now, and the two ways out when it moved.

export const AIM_LABEL: Record<AimCamera["status"], string> = { ok: "In place", moved: "Moved", covered: "Covered", dark: "Dark", learning: "Learning", unknown: "Not sure", lost: "Can't find its view" };
const AIM_DETAIL: Partial<Record<AimCamera["status"], string>> = {
  covered: "Almost no detail in the picture: something may be over the lens",
  learning: "Getting to know this camera",
  dark: "Lights off and no night vision: checked again when there's light",
  lost: "Nothing it knows has matched the picture for over a day: it may have been moved a long way",
};

export function AimPage({ id }: { id: string }) {
  const list = useData("aim", aim.list, 30_000);
  const c = list.data?.find((x) => x.id === id);
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run: act } = useAction();
  useEffect(() => void (document.title = "Camera aim · Porchlight"), []);

  const run = (fn: () => Promise<unknown>, done: string) =>
    act(async () => {
      await fn();
      setNote(done);
      list.reload();
    });

  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Settings" onClick={() => goBack("/settings")} />
        <div className="bar-title center">
          <div className="title">{c?.name ?? "Camera aim"}</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>
      {error && <p className="settings-banner error" role="alert">{error}</p>}
      {note && <p className="settings-banner">{note}</p>}
      {!c && <p className="hint settings-loading">{list.error ? `Can't load it: ${list.error}` : "Loading…"}</p>}
      {c && (
        <>
          <Group footer={`Checked every 5 minutes against the picture its zones were drawn on. Last check ${c.checked ? `${dayLabel(c.checked)} ${clock(c.checked)}` : "not yet"}.`}>
            <Row label={AIM_LABEL[c.status]} detail={c.status === "moved" ? c.describe : AIM_DETAIL[c.status]} value={c.since ? `${duration(Date.now() / 1000 - c.since)} ago` : undefined} />
          </Group>
          <div className="aim-pair">
            <figure>
              <img src={aim.image(c.id, "baseline", c.since)} alt="When the zones were drawn" />
              <figcaption className="small muted">Zones drawn on this</figcaption>
            </figure>
            <figure>
              <img src={aim.image(c.id, "latest", c.checked)} alt="Now" />
              <figcaption className="small muted">Now</figcaption>
            </figure>
          </div>
          {c.status === "moved" && (
            <Group
              title="Fix it"
              footer={`Shift zones moves every zone and ignore area with the picture${c.still.length ? " (the camera's own clock stays put)" : ""}; check them after on the camera's Zones page. Keep this aim if it was moved on purpose and you'll redraw the zones yourself.`}
            >
              <Row label="Shift zones to match" tone="accent" disabled={busy} onClick={() => run(() => aim.shift(c.id), "Zones shifted. The check starts over from this picture.")} />
              <Row label="Keep this aim" disabled={busy} onClick={() => run(() => aim.keep(c.id), "Kept. The check starts over from this picture within 5 minutes.")} />
              <Row label="Open zones" href={`/camera/${encodeURIComponent(c.id)}/zones`} />
            </Group>
          )}
          {c.status !== "moved" && (
            <Group footer="If the camera was re-aimed on purpose, start the check over from the picture as it is now.">
              <Row label="Use the current picture" disabled={busy} onClick={() => run(() => aim.keep(c.id), "The check starts over from this picture within 5 minutes.")} />
            </Group>
          )}
        </>
      )}
    </div>
  );
}
