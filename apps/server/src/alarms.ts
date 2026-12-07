import type { CameraConfig } from "./config.js";
import { MAX_OPEN_SECONDS } from "./grouping.js";
import { loadJson, saveJson } from "./jsonfile.js";
import { metrics } from "./metrics.js";
import { isAlarm, type Moment } from "./moments.js";
import type { NotifyPayload } from "./notifier.js";
import type { MomentSource } from "./source.js";

// Smoke and CO alarms heard by a camera's microphone (services/sound, cameras with "sound": true). Safety first: the
// push goes to everyone who can see that camera, whatever their camera rules, quiet hours or home/away (push.sendUrgent),
// and stays on screen. Once when the alarm is confirmed, once more if it's still sounding two minutes later, and again
// (with its own reminder) each time it stops for real (AGAIN_QUIET) and starts again inside the same moment. A failed push
// of any kind is retried. No Claude check: it's a sound, and the microphone hears the inside of the house.
// After an app restart: an alarm still sounding is pushed if it began within MAX_OPEN_SECONDS (2 h: an open track is read
// as ended 2 h after it began, grouping.ts), one that stopped within MAX_AGE is pushed as "went off" unless the pushes
// already made (`file`) say people were told.

export interface AlarmOptions {
  cameras: CameraConfig[];
  source: MomentSource;
  send: (p: NotifyPayload) => Promise<unknown>;
  publicUrl?: string; // absent = relative links (the service worker opens them on its own address)
  now?: () => number;
  log?: (msg: string) => void;
  file?: string; // what was pushed, kept across restarts (no second "sounding" for an alarm people were already told about)
}

const MAX_AGE = 10 * 60; // alarms that sounded this recently, or still are (no burst of old ones after a restart)
const REMIND = 120;
const RETRY_MAX = 30; // a failed alarm push is tried again after 3, 6, 12, 24, then every 30 s (was every pass: ~200 tries)
// "Sounding again" only after this long with audio flowing and none of the alarm's beeps (the sound service's `quiet`):
// a decoder restart, or a bark over a few groups, ended the alarm while it kept beeping and pushed "again" (PR 75 review).
// Under the 30 s moment gap by design: quiet longer than that is a new moment, and a new "sounding" push.
export const AGAIN_QUIET = 10;

const WHAT: Record<string, string> = { smoke_alarm: "Smoke alarm", co_alarm: "CO alarm" };

// first: the alarm was confirmed. again: it stopped and sounded again within the moment gap, so the sound service's new
// alarm joined the old moment (one moment in the list, but people must hear about it again). still: two minutes on.
type Kind = "first" | "again" | "still";

interface Sent {
  at: number; // its last first/again push
  reminded: boolean; // that push's "still sounding" went
  heard?: number; // when its alarm's latest group was heard at that push (the sound service's "heard"), if it says
  tracks: string[]; // the alarm tracks it covered
  seen: number; // last listed
  start: number; // the moment's start and end when last listed, for how far back to read
  end: number | null;
}

export function createAlarmAlerts(o: AlarmOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[alarms] ${m}`));
  const cams = o.cameras.filter((c) => c.sound);
  const sent = new Map<string, Sent>(); // moment id -> what was pushed for it
  // "moment id|kind" -> when to try that push again (and its moment's start, so later passes still read back to it)
  const failing = new Map<string, { next: number; wait: number; start: number }>();
  let swept = false; // one full read back to MAX_OPEN_SECONDS done since the start

  if (o.file) {
    try {
      const kept = loadJson<Record<string, Sent>>(o.file, { log }) ?? {};
      for (const [id, s] of Object.entries(kept)) if (s && Array.isArray(s.tracks) && typeof s.at === "number") sent.set(id, s);
    } catch (err) {
      log(`can't read ${o.file} (${err instanceof Error ? err.message : err}): starting as if nothing was pushed`);
    }
  }
  function save() {
    if (!o.file) return;
    try {
      saveJson(o.file, Object.fromEntries(sent));
    } catch (err) {
      log(`can't save ${o.file}: ${err instanceof Error ? err.message : err}`);
    }
  }

  async function push(m: Moment, cam: CameraConfig, kind: Kind): Promise<boolean> {
    const label = m.objects.find((x) => WHAT[x]) ?? "smoke_alarm";
    const base = (o.publicUrl ?? "").replace(/\/$/, "");
    // a first push for an alarm that already stopped (it sounded while the app was down) says so
    const stopped = kind === "first" && m.end !== null && m.end <= now();
    const title = stopped
      ? `${WHAT[label]} went off`
      : { first: `${WHAT[label]} sounding`, again: `${WHAT[label]} sounding again`, still: `${WHAT[label]} still sounding` }[kind];
    const more = stopped ? "; it has stopped" : { first: "", again: " again after it stopped", still: " for over two minutes" }[kind];
    const payload: NotifyPayload = {
      moment_id: m.id,
      camera: cam.id,
      camera_name: cam.name,
      label,
      status: "detected",
      title,
      message: `Heard by the ${cam.name} camera's microphone${more}. Tap to see the camera.`,
      image: `${base}/api/moments/${encodeURIComponent(m.id)}/snapshot.jpg`,
      url: `${base}/moments/${encodeURIComponent(m.id)}`,
    };
    try {
      await o.send(payload);
      metrics.notifications.inc({ result: "sent" });
      log(`${cam.id} ${m.id}: sent "${payload.title}"`);
      return true;
    } catch (err) {
      metrics.notifications.inc({ result: "failed" });
      log(`${cam.id} ${m.id}: send failed: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }

  async function tick(): Promise<number> {
    if (!cams.length) return 0;
    const t = now();
    let dirty = false;
    for (const [id, s] of sent) if (s.seen < t - 3600) (sent.delete(id), (dirty = true));
    for (const [id, f] of failing) if (f.next < t - 3600) failing.delete(id);
    // Moments are listed by start. The first pass after a start asks back as far as a track can stay open
    // (MAX_OPEN_SECONDS): an alarm that began 15 minutes ago and is still sounding must still be pushed. Later passes
    // only back to MAX_AGE or the start of an alarm they still follow (pushed or failing, open or ended within MAX_AGE,
    // so a re-trigger joining it is seen): any other new one begins after the last pass. Then keep only those still
    // sounding or that stopped within MAX_AGE.
    const live = [...sent.values()].filter((s) => s.end === null || s.end >= t - MAX_AGE).map((s) => s.start);
    const after = (swept ? Math.min(t - MAX_AGE, ...live, ...[...failing.values()].map((f) => f.start)) : t - MAX_OPEN_SECONDS) - 60;
    const listed = (await o.source.list({ cameras: cams, after, limit: 500 })).filter(isAlarm);
    swept = true;
    for (const m of listed) {
      const s = sent.get(m.id);
      if (s && s.end !== m.end) (s.end = m.end), (dirty = true); // ended long ago: no longer read back to
    }
    const moments = listed.filter((m) => m.end === null || m.end >= t - MAX_AGE);
    let n = 0;
    for (const m of moments) {
      const cam = cams.find((c) => c.id === m.cameraId)!;
      const s = sent.get(m.id);
      if (s) s.seen = t;
      let kind: Kind | null = null;
      if (!s) kind = "first";
      else {
        const added = m.eventIds.filter((id) => !s.tracks.includes(id));
        if (added.length && (await soundedAgain(m, added))) kind = "again";
        else {
          if (added.length) (s.tracks = [...s.tracks, ...added]), (dirty = true); // a flap: the same alarm going on
          // "still sounding" only once a group newer than the push was heard: a slowed CO alarm's track stays open
          // 144 s after its last group (one missed group is not an end), past REMIND (PR 86 secondary review)
          if (!s.reminded && m.end === null && t - s.at >= REMIND && heardSince(s, await heardOf(m))) kind = "still";
        }
      }
      if (!kind) continue;
      const key = `${m.id}|${kind}`; // each kind backs off on its own: a failing reminder never delays an "again"
      const f = failing.get(key);
      if (f && t < f.next) continue;
      if (await push(m, cam, kind)) {
        if (kind === "still") s!.reminded = true;
        else {
          const heard = await heardOf(m);
          sent.set(m.id, { at: t, reminded: false, tracks: [...m.eventIds], seen: t, start: m.start, end: m.end, ...(heard === undefined ? {} : { heard }) });
        }
        failing.delete(key);
        dirty = true;
        n++;
      } else {
        // every kind is tried again until it goes (a failed reminder used to be dropped for good)
        const wait = f ? Math.min(f.wait * 2, RETRY_MAX) : 3;
        failing.set(key, { next: t + wait, wait, start: m.start });
      }
    }
    if (dirty) save();
    return n;
  }

  // When the moment's alarm was last heard, if its tracks say (the sound service's "heard"); undefined when unsure.
  async function heardOf(m: Moment): Promise<number | undefined> {
    if (!o.source.tracksOf) return undefined;
    try {
      const hs = (await o.source.tracksOf(m)).map((x) => x.heard).filter((h): h is number => typeof h === "number");
      return hs.length ? Math.max(...hs) : undefined;
    } catch {
      return undefined;
    }
  }

  // A group heard since the push: when either side doesn't say (an older sound service, a push saved before), push.
  function heardSince(s: Sent, heard: number | undefined): boolean {
    return typeof s.heard !== "number" || heard === undefined || heard > s.heard;
  }

  // New tracks in a pushed alarm's moment: a real "again" when one of them came after AGAIN_QUIET of silence, or says
  // nothing about it (an older sound service, a source without tracks): when unsure, push.
  async function soundedAgain(m: Moment, added: string[]): Promise<boolean> {
    if (!o.source.tracksOf) return true;
    let tracks;
    try {
      tracks = await o.source.tracksOf(m);
    } catch {
      return true;
    }
    const ids = new Set(added);
    const fresh = tracks.filter((x) => ids.has(x.id));
    return fresh.length < added.length || fresh.some((x) => typeof x.quiet !== "number" || x.quiet >= AGAIN_QUIET);
  }

  function start(intervalMs = 3_000): () => void {
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      tick()
        .catch((err) => log(`pass failed: ${err instanceof Error ? err.message : err}`))
        .finally(() => (running = false));
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  return { tick, start };
}
