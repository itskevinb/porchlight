import type { CameraConfig } from "./config.js";
import { metrics } from "./metrics.js";
import { isAlarm, type Moment } from "./moments.js";
import type { NotifyPayload } from "./notifier.js";
import type { MomentSource } from "./source.js";

// Smoke and CO alarms heard by a camera's microphone (services/sound, cameras with "sound": true). Safety first: the
// push goes to everyone who can see that camera, whatever their camera rules, quiet hours or home/away (push.sendUrgent),
// and stays on screen. Once when the alarm is confirmed, and once more if it's still sounding two minutes later.
// No Claude check: it's a sound, and the microphone hears the inside of the house.

export interface AlarmOptions {
  cameras: CameraConfig[];
  source: MomentSource;
  send: (p: NotifyPayload) => Promise<unknown>;
  publicUrl?: string; // absent = relative links (the service worker opens them on its own address)
  now?: () => number;
  log?: (msg: string) => void;
}

const MAX_AGE = 10 * 60; // only alarms that started this recently (no burst of old ones after a restart)
const REMIND = 120;
const RETRY_MAX = 30; // a failed alarm push is tried again after 3, 6, 12, 24, then every 30 s (was every pass: ~200 tries)

const WHAT: Record<string, string> = { smoke_alarm: "Smoke alarm", co_alarm: "CO alarm" };

export function createAlarmAlerts(o: AlarmOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[alarms] ${m}`));
  const cams = o.cameras.filter((c) => c.sound);
  const sent = new Map<string, { at: number; reminded: boolean }>(); // moment id -> first push
  const failing = new Map<string, { next: number; wait: number }>(); // moment id -> when to try its first push again

  async function push(m: Moment, cam: CameraConfig, again: boolean): Promise<boolean> {
    const label = m.objects.find((x) => WHAT[x]) ?? "smoke_alarm";
    const base = (o.publicUrl ?? "").replace(/\/$/, "");
    const payload: NotifyPayload = {
      moment_id: m.id,
      camera: cam.id,
      camera_name: cam.name,
      label,
      status: "detected",
      title: again ? `${WHAT[label]} still sounding` : `${WHAT[label]} sounding`,
      message: `Heard by the ${cam.name} camera's microphone${again ? " for over two minutes" : ""}. Tap to see the camera.`,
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
    for (const [id, s] of sent) if (s.at < t - 3600) sent.delete(id);
    for (const [id, f] of failing) if (f.next < t - 3600) failing.delete(id);
    const moments = (await o.source.list({ cameras: cams, after: t - MAX_AGE, limit: 500 })).filter(isAlarm);
    let n = 0;
    for (const m of moments) {
      const cam = cams.find((c) => c.id === m.cameraId)!;
      const s = sent.get(m.id);
      if (!s) {
        const f = failing.get(m.id);
        if (f && t < f.next) continue;
        if (await push(m, cam, false)) {
          sent.set(m.id, { at: t, reminded: false });
          failing.delete(m.id);
          n++;
        } else {
          const wait = f ? Math.min(f.wait * 2, RETRY_MAX) : 3;
          failing.set(m.id, { next: t + wait, wait });
        }
      } else if (!s.reminded && m.end === null && t - s.at >= REMIND) {
        s.reminded = true;
        if (await push(m, cam, true)) n++;
      }
    }
    return n;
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
