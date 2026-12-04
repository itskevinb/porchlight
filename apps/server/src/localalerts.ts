import type { CameraConfig } from "./config.js";
import { labelRank as rank, type Moment } from "./moments.js";
import type { Held } from "./notifier.js";
import type { MomentSource } from "./source.js";

// Phone alerts straight from the local detector, for cameras Claude doesn't check (no API key on this install, Claude
// switched off for the camera, or an indoor camera). Cameras Claude checks keep the verdict-gated path (verifier.ts →
// notifier.onVerdict). Each alert moment notifies once, once more if a person joins one first pushed for something
// else (a car pulls in, then someone gets out), as the verifier checks again then, and again for a newcomer who comes
// long after (NEWCOMER_AFTER). A push only held back for now
// (cooldown, a pause) is offered again on the next pass: the notifier's age rule ends that. Alerts already there when
// the app started are never sent (a restart mustn't replay the last few minutes).

export interface LocalAlertsOptions {
  cameras: CameraConfig[]; // only the cameras this path covers, each with `notify`
  source: MomentSource;
  /** Sends the push; calls `held` when it was only held back for now (notifier.onDetection). */
  onAlert: (m: Moment, cam: CameraConfig, label: string, held: (why: Held) => void) => Promise<unknown>;
  now?: () => number;
  log?: (msg: string) => void;
  /** A moment must have lasted this long (or ended) before it alerts: one-frame blips stay quiet. */
  settleSeconds?: number;
  /** Only these of a camera's notify labels (default all): sounds on cameras Claude checks come this way (index.ts). */
  only?: (label: string) => boolean;
}

/** As far back as the verifier looks: a moment a dog kept open for 20 minutes still pushes the person who joins it. */
const LOOKBACK = 6 * 3600;

/**
 * A moment that was already handed over for a label of this rank (or a higher one) pushes again only for a newcomer:
 * a track of that label that started after nothing of it had been in view this long (a stranger who walks into the
 * kitchen the dogs keep busy, not the same person tracked again, nor a car pulling up beside a person just pushed).
 */
const NEWCOMER_AFTER = 120;

export function createLocalAlerts(o: LocalAlertsOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[alerts] ${m}`));
  const cams = new Map(o.cameras.filter((c) => c.notify).map((c) => [c.id, c]));
  // All by track id. A push is about one track (the label's newest alert track, alertBy): `handled` and `waiting` hold
  // that track, so a new one in the same moment can still push. `ranks` holds, under every track the moment had then,
  // the best rank it was handed over for, so a moment whose id changes (an earlier track written late, two moments
  // joined; as verifier.ts) still knows.
  const handled = new Set<string>(); // tracks pushed for, or dropped (too old, look-alike, nobody wanted it)
  const waiting = new Map<string, Held>(); // track -> held back for now, offered again next pass
  const ranks = new Map<string, number>(); // track -> best rank its moment was handed over for
  let seeded = false;

  const idsOf = (m: Moment) => [...new Set([m.id, ...m.eventIds])];
  const trackOf = (m: Moment, label: string) => m.alertBy?.[label]?.track ?? m.key ?? m.id;
  function settle(m: Moment, label: string) {
    handled.add(trackOf(m, label));
    for (const id of idsOf(m)) ranks.set(id, Math.min(ranks.get(id) ?? Infinity, rank(label)));
  }
  /** Worth offering: its track not handled yet, and either a rank this moment hasn't had or a newcomer. */
  function news(m: Moment, label: string): boolean {
    if (handled.has(trackOf(m, label))) return false;
    const had = Math.min(...idsOf(m).map((id) => ranks.get(id) ?? Infinity));
    return had > rank(label) || (m.alertBy?.[label]?.after ?? 0) >= NEWCOMER_AFTER;
  }

  /** The notify labels a moment could push for (one of its alert tracks has it), a person first. */
  function labelsOf(m: Moment, cam: CameraConfig | undefined): string[] {
    const have = m.alertBy ? Object.keys(m.alertBy) : m.objects;
    const ok = (cam?.notify?.labels ?? []).filter((l) => have.includes(l) && (o.only?.(l) ?? true));
    return ok.sort((a, b) => rank(a) - rank(b));
  }

  async function tick(): Promise<number> {
    if (cams.size === 0) return 0;
    const moments = await o.source.list({ cameras: [...cams.values()], after: now() - LOOKBACK, limit: 500 });
    if (!seeded) {
      // only what was already a pushable alert: a detection that becomes one after the restart is still news, and so
      // is a person who joins one, or a notify label that joins an alert no notify label had
      for (const m of moments) {
        if (m.severity !== "alert") continue;
        for (const label of labelsOf(m, cams.get(m.cameraId))) settle(m, label);
      }
      seeded = true;
      return 0;
    }
    let sent = 0;
    for (const m of moments.sort((a, b) => a.start - b.start)) {
      if (m.severity !== "alert") continue;
      if (m.end == null && now() - m.start < (o.settleSeconds ?? 2)) continue;
      const cam = cams.get(m.cameraId);
      if (!cam) continue;
      // the first label whose newest track is still news: a person who joins after the car, a stranger long after
      const label = labelsOf(m, cam).find((l) => news(m, l));
      if (!label) continue;
      const track = trackOf(m, label);
      // held by a pause: offered again only while it is happening (what happened during the pause stays unpushed).
      // Kept held while it looks ended: a track that comes back within the moment gap reopens the same moment. Only
      // this track's own hold counts: someone new who came and went after the pause is still news.
      const was = waiting.get(track);
      if (was === "paused" && m.end != null) continue;
      const hold: { why?: Held } = {};
      await o.onAlert(m, cam, label, (why) => (hold.why = why)).catch((e) => log(`${cam.id} ${m.id}: ${e}`));
      if (hold.why) {
        if (!was) log(`${cam.id} ${m.id}: ${label} held back (${hold.why}), offered again while it lasts`);
        waiting.set(track, hold.why);
        continue;
      }
      waiting.delete(track);
      settle(m, label); // sent, or dropped (too old after a pause, a look-alike): a newcomer can still push
      sent++;
    }
    for (const seen of [handled, waiting, ranks]) if (seen.size > 20_000) for (const id of [...seen.keys()].slice(0, 10_000)) seen.delete(id);
    return sent;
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
    return () => clearInterval(timer);
  }

  return { tick, start };
}
