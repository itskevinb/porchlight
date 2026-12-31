import { useEffect, useState } from "react";
import { loadMe, useAuth } from "../auth";
import { BackButton } from "../components/Nav";
import { Group, Row } from "../components/SettingsUi";
import { goBack } from "../router";
import { http } from "../http";
import { inHouse } from "../zone";

// This install (admins): the house's time zone and the Claude API key. Saving restarts the app for a few seconds.

interface Site {
  timeZone: string;
  vision?: "sol" | "claude-with-sol" | "claude" | "off";
  claude: "server" | "app" | null; // server = set on the server (can't change here)
  boot: string; // changes when the app restarts
  storage: {
    dir: string;
    where: string | null; // host folder or share, when the install says
    size: number | null;
    avail: number | null;
    at: number | null; // when per-camera usage was last measured (every 10 min)
    maxUsePercent: number; // 0 = no limit
    cameras: { id: string; name: string; bytes: number | null; oldest: number | null; days: number | null; eventsOnly: boolean }[];
  } | null;
}

const LIMITS = [0, 70, 80, 90, 95];
const size = (b: number) => (b >= 1e12 ? `${(b / 1e12).toFixed(1)} TB` : b >= 1e9 ? `${Math.round(b / 1e9)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
const since = (t: number) => new Date(t * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", ...inHouse() });

/**
 * After a save that restarts the app: wait for the new process (a new boot id, not just any answer: the old one may
 * still be exiting), then fetch `me` again so every open page shows times in the zone just saved (zone.ts). null
 * when it hasn't come back after `tries` checks.
 */
export async function untilRestarted<S extends { boot: string }>(
  get: () => Promise<S | null>,
  before: string | undefined,
  wait = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  tries = 60,
): Promise<S | null> {
  for (let i = 0; i < tries; i++) {
    await wait(1500);
    const s = await get();
    if (s && s.boot !== before) {
      await loadMe(); // the zone comes with me (none while it is only UTC: each phone keeps its own)
      return s;
    }
  }
  return null;
}

const call = <T,>(method: string, body?: unknown) => http<T>("/api/setup/site", { method, body: body || undefined });

const ZONES: string[] = (() => {
  try {
    return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return [];
  }
})();

export function InstallPage() {
  const auth = useAuth();
  const me = auth.kind === "in" ? auth.me : null;
  const [site, setSite] = useState<Site | null>(null);
  const [tz, setTz] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = () =>
    call<Site>("GET").then((s) => {
      setSite(s);
      setTz(s.timeZone);
    }, (e: Error) => setError(e.message));
  useEffect(() => {
    document.title = "This install · Settings";
    load();
  }, []);

  if (!me?.admin) return null;

  async function saveLimit(maxUsePercent: number) {
    setBusy(true);
    setError(null);
    try {
      await call("PUT", { maxUsePercent });
      await load();
      setNote(maxUsePercent ? `Space limit set: oldest recordings go once the disk is ${maxUsePercent}% full.` : "Space limit off.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function save(body: { timeZone?: string; claudeKey?: string | null }, done: string) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const before = site?.boot;
      await call("PUT", body);
      setKey("");
      setNote(`${done} Restarting…`);
      const s = await untilRestarted(() => call<Site>("GET").catch(() => null), before);
      if (!s) return setError("The app hasn't come back after 90 seconds. Check its log.");
      setSite(s);
      setTz(s.timeZone);
      setNote(done);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Settings" onClick={() => goBack("/settings")} />
        <div className="bar-title center">
          <div className="title">This install</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>
      {error && <p className="settings-banner error" role="alert">{error}</p>}
      {note && <p className="settings-banner">{note}</p>}
      {!site && !error && <p className="hint settings-loading">Loading…</p>}

      {site && (
        <>
          <Group title="Time zone" footer="The web app and the iPhone app show times in this zone on any phone, and quiet hours, Ask's answers and the times Claude writes use it. The Apple Watch app, widgets and Live Activity still use the phone's own zone.">
            <label className="row row-tap">
              <span className="row-text">
                <span className="row-label">Time zone</span>
              </span>
              <select className="row-select" value={tz} onChange={(e) => setTz(e.target.value)} disabled={busy}>
                {[...new Set([tz, ...ZONES])].map((z) => (
                  <option key={z} value={z}>{z.replace(/_/g, " ")}</option>
                ))}
              </select>
            </label>
            {tz !== here && site.timeZone !== here && <Row label={`Use this device's (${here.replace(/_/g, " ")})`} tone="accent" disabled={busy} onClick={() => setTz(here)} />}
            {tz !== site.timeZone && <Row label="Save time zone" tone="accent" disabled={busy} onClick={() => save({ timeZone: tz }, "Time zone saved.")} />}
          </Group>

          {site.storage && <Storage s={site.storage} busy={busy} onLimit={saveLimit} />}

          <Group
            title="Claude"
            footer={
              <>
                {site.vision === "sol"
                  ? "OpenAI checks outdoor pictures first. If it cannot answer, Anthropic (Claude) can receive the same pictures and text."
                  : site.vision === "claude-with-sol"
                  ? "Anthropic (Claude) checks outdoor pictures first. On temporary failure or timeout, OpenAI can receive the same pictures and text. After a timeout and successful fallback, OpenAI checks directly for up to 15 seconds."
                  : site.vision === "off" ? "Outdoor picture checks are off." : "Anthropic (Claude) checks outdoor pictures."}{" "}
                Checks for alerts and people send a camera name or note, the detection, a frame and a close-up
                that can show a face. A moment can be checked up to three times. "Alert in your words" sends the
                same pictures and your phrase. The package check sends before and after pictures. Only Anthropic
                receives Ask questions and a text log of moments on cameras you can see, indoor cameras and heard
                sounds included, along with names you gave people. Never sent: any picture from an indoor camera,
                recordings, audio or face vectors. Claude keys come from console.anthropic.com.
              </>
            }
          >
            <Row label="Status" value={site.claude === "server" ? "On (key set on the server)" : site.claude === "app" ? "On" : "Off"} />
            {site.claude !== "server" && (
              <>
                <label className="row row-field">
                  <span className="row-label">API key</span>
                  <input type="password" value={key} placeholder={site.claude ? "saved (type to replace)" : "sk-ant-…"} autoComplete="off" onChange={(e) => setKey(e.target.value)} />
                </label>
                {key.trim() && <Row label="Check and save the key" tone="accent" disabled={busy} onClick={() => save({ claudeKey: key.trim() }, "Key saved. Claude is on.")} />}
                {site.claude === "app" && !key && <Row label="Remove the key" tone="danger" disabled={busy} onClick={() => save({ claudeKey: null }, "Key removed. Claude is off.")} />}
              </>
            )}
          </Group>
        </>
      )}
    </div>
  );
}

/** Where recordings live, how full the disk is, what each camera uses, and the space limit. */
function Storage({ s, busy, onLimit }: { s: NonNullable<Site["storage"]>; busy: boolean; onLimit: (p: number) => void }) {
  const used = s.size && s.avail != null ? s.size - s.avail : null;
  const pct = used != null && s.size ? Math.round((100 * used) / s.size) : null;
  return (
    <Group
      title="Storage"
      footer={
        <>
          Recordings are kept for each camera's number of days, and the space limit deletes the oldest first if the disk
          fills before that. To put recordings on another disk or a NAS (NFS or SMB), set PORCHLIGHT_RECORDINGS when
          installing; see the install guide.
        </>
      }
    >
      <Row label="Recordings" value={s.where ?? s.dir} />
      {used != null && s.size != null && (
        <div className="row storage-row">
          <span className="row-text">
            <span className="row-label">
              {size(used)} of {size(s.size)} used{pct != null ? ` (${pct}%)` : ""}
            </span>
            <span className="storage-bar" aria-hidden="true">
              <span style={{ width: `${pct ?? 0}%` }} />
              {s.maxUsePercent > 0 && <i style={{ left: `${s.maxUsePercent}%` }} />}
            </span>
            <span className="row-detail">{size(s.avail ?? 0)} free</span>
          </span>
        </div>
      )}
      {s.cameras.map((c) => (
        <Row
          key={c.id}
          label={c.name}
          detail={
            c.days == null
              ? "Not recorded"
              : [
                  c.bytes != null ? size(c.bytes) : "measuring…",
                  `keeps ${c.days} ${c.days === 1 ? "day" : "days"}${c.eventsOnly ? " (activity only)" : ""}`,
                  c.oldest ? `since ${since(c.oldest)}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
          }
        />
      ))}
      <label className="row row-tap">
        <span className="row-text">
          <span className="row-label">Space limit</span>
          <span className="row-detail">{s.maxUsePercent ? `Oldest recordings go when the disk is ${s.maxUsePercent}% full` : "Off: only each camera's days apply"}</span>
        </span>
        <select className="row-select" value={s.maxUsePercent} disabled={busy} onChange={(e) => onLimit(Number(e.target.value))}>
          {LIMITS.map((l) => (
            <option key={l} value={l}>{l ? `${l}% of the disk` : "Off"}</option>
          ))}
        </select>
      </label>
    </Group>
  );
}
