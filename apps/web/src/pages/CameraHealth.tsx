import { useEffect } from "react";
import { useData } from "../api";
import { useAuth } from "../auth";
import { BackButton } from "../components/Nav";
import { Group, Row } from "../components/SettingsUi";
import { clock, dayLabel, duration } from "../format";
import { cameraHealth, HEALTH_LABEL, needsLook, type CameraHealth } from "../health";
import { goBack } from "../router";

// Settings → Camera health: every camera this person sees, worst check first, and what each check says.

const STREAM = { ok: "Video arriving", partial: "A live stream stalled", down: "No video", unknown: "Not being read" } as const;
const RECORDING = { ok: "Recording", stale: "Not recording", off: "Not recorded", "events-only": "Around activity" } as const;
const AIM = { ok: "In place", moved: "Moved", covered: "Covered", dark: "Too dark", lost: "Can't find its view", learning: "Learning", off: "Not checked", unknown: "Not sure" } as const;
const SHARP = { ok: "Sharp", blurry: "Blurry", unknown: "Not sure" } as const;

function Checks({ c, admin }: { c: CameraHealth; admin: boolean }) {
  const age = c.newestSegmentAge === null ? undefined : `newest ${duration(c.newestSegmentAge)} ago`;
  return (
    <Group
      title={c.name}
      footer={c.state === "ok" ? undefined : `${c.detail}${c.since ? `. Since ${dayLabel(c.since)} ${clock(c.since)}` : ""}.`}
    >
      <Row label="State" value={<span className={needsLook(c.state) ? "danger" : undefined}>{HEALTH_LABEL[c.state]}</span>} detail={c.state === "ok" ? c.detail : undefined} />
      <Row label="Stream" value={<span className={c.checks.stream === "down" ? "danger" : undefined}>{STREAM[c.checks.stream]}</span>} />
      <Row label="Recording" detail={age} value={<span className={c.checks.recording === "stale" ? "danger" : undefined}>{RECORDING[c.checks.recording]}</span>} />
      <Row
        label="Aim"
        value={<span className={["moved", "covered", "lost"].includes(c.checks.aim) ? "danger" : undefined}>{AIM[c.checks.aim]}</span>}
        href={admin && c.checks.aim !== "off" ? `/settings/aim/${encodeURIComponent(c.id)}` : undefined}
      />
      <Row label="Sharpness" value={<span className={c.checks.sharp === "blurry" ? "danger" : undefined}>{SHARP[c.checks.sharp]}</span>} />
    </Group>
  );
}

export function CameraHealthPage() {
  const auth = useAuth();
  const admin = auth.kind === "in" && !!auth.me.admin;
  const h = useData("cameraHealth", cameraHealth.list, 30_000);
  useEffect(() => void (document.title = "Camera health · Porchlight"), []);
  const cams = h.data?.cameras ?? [];
  const bad = cams.filter((c) => needsLook(c.state));

  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Settings" onClick={() => goBack("/settings")} />
        <div className="bar-title center">
          <div className="title">Camera health</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>
      {!h.data && <p className="hint settings-loading">{h.error ? `Can't load it: ${h.error}` : "Loading…"}</p>}
      {h.data && (
        <>
          <p className={`settings-banner${bad.length ? " error" : ""}`}>
            {bad.length === 0 ? "Every camera is fine." : bad.length === 1 ? `${bad[0].name} needs a look.` : `${bad.length} cameras need a look.`}
            {h.data.checked ? ` Checked ${clock(h.data.checked)}.` : ""}
          </p>
          {[...bad, ...cams.filter((c) => !needsLook(c.state))].map((c) => (
            <Checks key={c.id} c={c} admin={admin} />
          ))}
          <p className="hint small" style={{ margin: "0 16px 24px" }}>
            Stream: video reaching Porchlight. Recording: the newest footage. Aim and sharpness: a picture every 5 minutes
            against what the camera usually shows.
          </p>
        </>
      )}
    </div>
  );
}
