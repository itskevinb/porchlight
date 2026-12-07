import { offsite, useCameras, useData, type OffsiteStatus } from "../api";
import { BackButton } from "../components/Nav";
import { Group, Row } from "../components/SettingsUi";
import { clock, dayLabel, lastUsed } from "../format";
import { goBack } from "../router";
import { inHouse } from "../zone";

// Settings → Off-site copies (admins): on or off and why, the bucket, what is waiting, the last copy, failures, and the
// recent copies with how long the bucket keeps them (apps/server/src/offsite.ts, GET /api/offsite/status).

const mb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.max(1, Math.round(b / 1e3))} kB`);
const date = (t: number) => new Date(t * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", ...inHouse() });
const parts = (n: number) => `${n} ${n === 1 ? "part" : "parts"}`;

export function OffsitePage() {
  const s = useData("offsite-status", offsite.status, 15_000);
  const cameras = useCameras();
  const name = (id: string) => cameras.find((c) => c.id === id)?.name ?? id;
  const st = s.data;
  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Settings" onClick={() => goBack("/settings")} />
        <div className="bar-title center">
          <div className="title">Off-site copies</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>
      {!st && <p className="hint settings-loading">{s.error ? `Can't load it: ${s.error}` : "Loading…"}</p>}
      {st && <Status st={st} />}
      {st && st.recent.length > 0 && (
        <Group title="Recent copies" footer="Each copy is hidden in the bucket when its keep time is up, and the bucket removes hidden files 14 days later.">
          {st.recent.map((r) => (
            <Row
              key={r.momentId}
              label={`${r.starred ? "★ " : ""}${name(r.camera)}`}
              detail={`${dayLabel(r.start)} ${clock(r.start)} · ${r.parts ? `${parts(r.parts)}, ${mb(r.bytes)}` : "nothing sent yet"} · kept until ${date(r.keptUntil)}`}
              value={r.failing ? <span className="danger">Trying again</span> : r.done ? undefined : "Copying"}
              href={`/moments/${encodeURIComponent(r.momentId)}`}
            />
          ))}
        </Group>
      )}
    </div>
  );
}

function Status({ st }: { st: OffsiteStatus }) {
  const what = [st.important.alerts && "alerts", st.important.people && "every moment with a person", st.important.starred && "starred moments"].filter(Boolean).join(", ") || "nothing";
  return (
    <>
      <Group footer={st.enabled ? "Clips of outdoor cameras go to the bucket in two-minute parts as they are recorded. Indoor cameras are never copied." : "Nothing leaves the house. deploy/README.md, \"Off-site copies\", has the steps to turn it on."}>
        <Row label="Off-site copies" value={st.enabled ? <span className="accent">On</span> : "Off"} detail={st.enabled ? undefined : st.reason ?? undefined} />
        {st.bucket && <Row label="Bucket" value={`${st.bucket}/${st.prefix ?? ""}`} />}
      </Group>
      {st.enabled && (
        <Group title="Now">
          <Row label="In the bucket" value={st.copies.moments ? `${st.copies.moments} ${st.copies.moments === 1 ? "moment" : "moments"} · ${mb(st.copies.bytes)}` : "Nothing yet"} />
          <Row label="Waiting to go" value={st.pending ? String(st.pending) : "Nothing"} />
          <Row label="Last copy" value={st.lastSuccess ? lastUsed(st.lastSuccess) : "None yet"} />
          <Row
            label="Failures in the last hour"
            value={st.failuresLastHour ? <span className="danger">{st.failuresLastHour}</span> : "None"}
            detail={st.lastError ?? undefined}
          />
        </Group>
      )}
      <Group title="What is copied" footer="Hushed moments are copied too: Claude sometimes hushes a real person. Set in the config file (offsite.important).">
        <Row label="Moments" detail={what} />
        <Row label="Kept" value={st.important.starred && st.starredKeepDays !== st.keepDays ? `${st.keepDays} days, starred ${st.starredKeepDays}` : `${st.keepDays} days`} />
      </Group>
    </>
  );
}
