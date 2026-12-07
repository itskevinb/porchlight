import type { CameraConfig, Config } from "./config.js";
import { metrics } from "./metrics.js";
import type { CameraState, Presence } from "./presence.js";

// Doorbell (off until config.doorbell is set and the DOORBELL_TOKEN credential exists): while a person is at the front
// door, POST a URL on the house's LAN with a bearer token, e.g. to dip the music in a couple of rooms. The person comes
// from presence.ts, the same Claude-gated state Home Assistant gets: verified, or not answered after
// presence.verifyTimeoutSeconds; a hushed one never counts. One camera only (`doorbell.camera`).
//
// When: at once when the person turns present, then every `repeatSeconds` while a track is still open; never while only
// "held" after they left. Every ring, an arrival's too, is at least repeatSeconds after the last one, so with the
// receiver's numbers (2026-12-05: a ring inside its 3 s cooldown is dropped, each counted ring holds 10 s) repeats of 5 s
// never land in the cooldown and the hold never runs out while someone is there. Set repeatSeconds above the cooldown
// and below the hold. Fire-and-forget: the presence listener returns at once, one ring at most in flight, each with its own
// timeout, so a slow or dead receiver delays nothing (detection, alerts, the HA link). No retries: a failure only
// stretches the gap before the next ring (doubling up to MAX_GAP_S), a success or a new visit resets it. 429 (too fast)
// is harmless. Failures are logged at most once per LOG_EVERY_S, whatever their kind.
// The token goes only in the Authorization header: never in a log line, a metric or an error message.

/** The longest gap between rings while the receiver keeps failing. */
export const MAX_GAP_S = 120;
/** A failure is logged at most this often, any kind (the count in between is in the next line and the metric). */
export const LOG_EVERY_S = 600;

type Status = "202" | "2xx" | "401" | "403" | "429" | "502" | "503" | "other" | "timeout" | "network";
type Result = "rung" | "too_fast" | "failed";

export interface DoorbellOptions {
  presence: Pick<Presence, "state" | "subscribe">;
  camera: string;
  url: string;
  token: string;
  repeatSeconds: number;
  timeoutSeconds: number;
  /** Seconds (tests). */
  now?: () => number;
  fetch?: typeof fetch;
  log?: (msg: string) => void;
}

function statusOf(code: number): Status {
  if (code === 202) return "202";
  if (code >= 200 && code < 300) return "2xx";
  if (code === 401 || code === 403 || code === 429 || code === 502 || code === 503) return String(code) as Status;
  return "other";
}

const resultOf = (s: Status): Result => (s === "202" || s === "2xx" ? "rung" : s === "429" ? "too_fast" : "failed");

const HELP: Partial<Record<Status, string>> = {
  "401": "the token was refused (wrong, missing, or the doorbell is off on that side)",
  "403": "refused as not on the LAN (a proxy in between?)",
  "502": "the receiver is up but its music side refused",
  "503": "the receiver is up but its music side is down",
  timeout: "no answer in time",
  network: "couldn't connect",
};

/** The host[:port] the log names (never the token, never a login in the URL). */
const where = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
};

export function createDoorbell(o: DoorbellOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const doFetch = o.fetch ?? fetch;
  const log = o.log ?? ((m: string) => console.log(`[doorbell] ${m}`));
  const host = where(o.url);
  for (const [result, status] of [["rung", "202"], ["failed", "timeout"], ["failed", "network"], ["failed", "401"]] as const) metrics.doorbellRings.inc({ result, status }, 0);

  let inFlight = false;
  let lastRing = -Infinity;
  let failures = 0; // in a row this visit: the backoff (a new visit starts from repeatSeconds again)
  let failedRun = 0; // in a row, across visits: for the "answered again" line
  let lastLog: { at: number } | null = null; // one limit for every kind of failure
  let quiet = 0; // failures not logged since lastLog
  let stopped = false;

  const gap = () => Math.min(MAX_GAP_S, o.repeatSeconds * 2 ** Math.min(failures, 10));
  /** A person there now: present with an open track (clearAt is set only while held after they left). */
  const there = (rows: CameraState[]) => {
    const p = rows.find((r) => r.camera === o.camera)?.person;
    return !!p?.on && p.clearAt === null;
  };

  function settle(status: Status, t: number) {
    const result = resultOf(status);
    metrics.doorbellRings.inc({ result, status });
    if (result === "failed") {
      failures++;
      failedRun++;
      if (!lastLog || t - lastLog.at >= LOG_EVERY_S) {
        const more = quiet ? ` (${quiet} more failed since the last line)` : "";
        log(`ring to ${host} failed: ${status === "timeout" || status === "network" ? status : `HTTP ${status}`}, ${HELP[status] ?? "unexpected answer"}; next try in ${gap()} s at the earliest${more}`);
        lastLog = { at: t };
        quiet = 0;
      } else quiet++;
      return;
    }
    if (failedRun && lastLog) log(`ring to ${host} answered again (HTTP ${status === "2xx" ? "2xx" : status}) after ${failedRun} failed`);
    failures = 0;
    failedRun = 0;
    lastLog = null;
    quiet = 0;
  }

  async function ring(t: number) {
    inFlight = true;
    lastRing = t;
    let status: Status;
    try {
      const r = await doFetch(o.url, {
        method: "POST",
        headers: { authorization: `Bearer ${o.token}` },
        redirect: "manual", // a redirect is an "other" answer, never followed with the token
        signal: AbortSignal.timeout(Math.max(1, Math.round(o.timeoutSeconds * 1000))), // an integer, or it throws
      });
      status = statusOf(r.status);
      await r.body?.cancel().catch(() => {});
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      status = name === "TimeoutError" || name === "AbortError" ? "timeout" : "network";
    } finally {
      inFlight = false;
    }
    settle(status, now());
  }

  /**
   * Synchronous: decides, and starts a ring without waiting for it. An arrival rings at once only when the last ring is
   * repeatSeconds old: one sooner would fall inside the receiver's cooldown, be dropped, and push the next counted ring out.
   */
  function check(rows: CameraState[] = o.presence.state()): boolean {
    // nobody there at all (not even held): the next visit's first ring isn't held back by this one's failures
    if (!rows.find((r) => r.camera === o.camera)?.person.on) failures = 0;
    if (stopped || inFlight || !there(rows)) return false;
    const t = now();
    if (t - lastRing < gap()) return false;
    void ring(t).catch(() => {});
    return true;
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;
  /** Rings on the person turning present (the presence event), and checks every 250 ms for the repeats (gaps of repeatSeconds + 0.25 s at most). */
  function start(intervalMs = 250) {
    unsubscribe = o.presence.subscribe((e) => {
      if (e.type === "presence" && e.camera === o.camera && e.kind === "person") check();
    });
    timer = setInterval(() => check(), intervalMs);
    timer.unref?.();
  }
  function stop() {
    stopped = true;
    unsubscribe?.();
    if (timer) clearInterval(timer);
  }

  return { check, start, stop, inFlight: () => inFlight };
}

export type Doorbell = ReturnType<typeof createDoorbell>;

/** Whether the doorbell can run with this config and token, and why not. */
export function doorbellPlan(
  cfg: Config["doorbell"],
  cameras: Pick<CameraConfig, "id" | "detect">[],
  token: string | null,
): { on: true } | { on: false; why: string } {
  if (!cfg) return { on: false, why: "not configured" };
  if (!token) return { on: false, why: "no DOORBELL_TOKEN credential" };
  const cam = cameras.find((c) => c.id === cfg.camera);
  if (!cam) return { on: false, why: `no camera ${cfg.camera}` };
  if (!cam.detect) return { on: false, why: `${cfg.camera} has detection off` };
  return { on: true };
}
