import { claudeMaySee, type CameraConfig } from "./config.js";
import { isTransient, type Describer } from "./describer.js";
import { isHeard, type Moment } from "./moments.js";
import type { MomentSource, VerifyInput } from "./source.js";
import type { Verdict, VerdictStore } from "./verdicts.js";
import { metrics } from "./metrics.js";

// Background pass: find moments (finished, or ongoing for waitSeconds: claude.waitSeconds, 0 since 2026-11-24) on cameras with `describe: true`, ask the describer
// about the moment's key detection, and store a verdict. If an alert-worthy detection later becomes the key (a dog
// moment that a person walks into), the moment is checked again. A verdict that lands before the moment is an alert
// (a car visit whose driver hasn't reached the porch zone yet) goes to onVerdict again, once, when it becomes one.
// Bounded: at most `maxPerHour` calls, one at a time. Polls every second and picks again after each call, alerts on
// cameras that push first (2026-11-24: a porch visitor waited behind back-yard checks and a 5 s poll), then oldest.

export interface VerifierOptions {
  cameras: CameraConfig[];
  source: MomentSource;
  describer: Describer;
  store: VerdictStore;
  maxPerHour: number;
  lookbackSeconds?: number; // only moments that started within this window (default 6 h)
  waitSeconds?: number; // after the first sighting before asking: index.ts passes claude.waitSeconds (default 0); unset here, 3
  now?: () => number; // epoch seconds (tests)
  log?: (msg: string) => void;
  /** Called after a verdict is stored (the notifier). Errors are logged, never fatal. */
  onVerdict?: (m: Moment, cam: CameraConfig, v: Verdict) => Promise<unknown>;
}

const MAX_ATTEMPTS = 3;
const MAX_CHECKS = 3; // per moment, re-checks included

export function createVerifier(o: VerifierOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[verifier] ${m}`));
  const cams = new Map(o.cameras.filter(claudeMaySee).map((c) => [c.id, c]));
  // start at 0 so PorchlightAlertUnchecked's increase() sees the first one after a start (TEST-5)
  for (const id of cams.keys()) for (const reason of ["failed", "no_snapshot"]) metrics.verifierUnchecked.inc({ camera: id, reason }, 0);
  const calls: number[] = [];
  const notYetAlert = new Map<string, number>(); // moment id → when its verdict was handed over before it was an alert

  function budgetLeft(): number {
    const hourAgo = now() - 3600;
    while (calls.length && calls[0] < hourAgo) calls.shift();
    return o.maxPerHour - calls.length;
  }

  /** Keep a verdict. It is held in memory first, so a failed save (disk full) never blocks the push or re-asks Claude. */
  function keep(id: string, v: Verdict): void {
    try {
      o.store.set(id, v);
    } catch (err) {
      log(`${id}: verdict kept in memory, saving it failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * The moment's verdict. A moment's id is its earliest track's, so a track first seen earlier but written later (or a
   * merge) gives it a new id: a verdict stored under one of its tracks moves to the new id (no second call, no orphan).
   */
  function verdictOf(m: Moment): Verdict | undefined {
    const v = o.store.get(m.id);
    if (v) return v;
    for (const t of m.eventIds) {
      if (t === m.id) continue;
      const old = o.store.get(t);
      if (!old) continue;
      keep(m.id, old);
      if (notYetAlert.has(t)) notYetAlert.set(m.id, notYetAlert.get(t)!);
      log(`${m.cameraId} ${m.id}: was ${t}, verdict moved`);
      return old;
    }
    return undefined;
  }

  async function verifyOne(m: Moment, cam: CameraConfig, prior?: Verdict): Promise<void> {
    const id = m.id;
    calls.push(now());
    const asked = Date.now();
    const recheck = !!prior && prior.status !== "failed";
    const attempts = (prior?.status === "failed" ? (prior.attempts ?? 0) : 0) + 1;
    let input: VerifyInput | null = null;
    try {
      input = await o.source.verifyInput(m);
      if (!input) throw new Error("no snapshot for this moment");
      const res = await o.describer.describe({ label: input.label, score: input.score, cameraNote: cam.note ?? cam.name.toLowerCase(), frame: input.frame, closeup: input.closeup });
      const status: Verdict["status"] = res.actual === "unclear" ? "unsure" : res.is_real ? "verified" : "hushed";
      const checks = (recheck ? (prior.checks ?? 1) : 0) + 1;
      const verdict: Verdict = { status, checked: input.label, actual: res.actual, description: res.description.trim(), model: o.describer.model, at: now(), attempts, track: input.key, checks };
      keep(id, verdict);
      metrics.verifierChecks.inc({ result: status });
      metrics.verifierLastSuccess.set({}, now());
      // stage timings (measured, not guessed): how long Claude took, and how long after the first sighting it answered
      log(`${cam.id} ${id}: ${input.label} → ${status} (${res.actual}; Claude ${((Date.now() - asked) / 1000).toFixed(1)} s, ${(now() - m.start).toFixed(1)} s after first sighting)`);
      if (o.onVerdict) await o.onVerdict(m, cam, verdict).catch((e) => log(`${cam.id} ${id}: notify hook failed: ${e}`));
      if (m.severity !== "alert" && status !== "hushed") notYetAlert.set(id, now());
      else notYetAlert.delete(id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (recheck) {
        // a failed re-check keeps the earlier verdict (its description, its hushed or verified state)
        const n = (prior.recheckAttempts ?? 0) + 1;
        const again = isTransient(err) && n < MAX_ATTEMPTS;
        keep(id, { ...prior, recheckAttempts: again ? n : MAX_ATTEMPTS });
        metrics.verifierChecks.inc({ result: again ? "retry" : "failed" });
        log(`${cam.id} ${id}: re-check ${again ? "hit a transient error, will retry" : "failed, earlier verdict kept"}: ${msg}`);
        return;
      }
      if (isTransient(err) && attempts < MAX_ATTEMPTS) {
        // leave a marker so the attempt counts, but keep it eligible for the next pass
        keep(id, { status: "failed", checked: "", actual: "", description: "", model: o.describer.model, at: now(), attempts });
        metrics.verifierChecks.inc({ result: "retry" });
        log(`${cam.id} ${id}: transient error, will retry: ${msg}`);
        return;
      }
      keep(id, { status: "failed", checked: "", actual: "", description: msg.slice(0, 200), model: o.describer.model, at: now(), attempts: MAX_ATTEMPTS });
      metrics.verifierChecks.inc({ result: "failed" });
      // on a camera Claude checks, no verdict means no push: counted so an alert rule says so (CORE-2)
      if (m.severity === "alert") metrics.verifierUnchecked.inc({ camera: cam.id, reason: input ? "failed" : "no_snapshot" });
      log(`${cam.id} ${id}: failed: ${msg}`);
    }
  }

  /** Does this moment need a (new) check? */
  function due(m: Moment): boolean {
    const v = verdictOf(m);
    if (!v) return true;
    if (v.status === "failed") return (v.attempts ?? 0) < MAX_ATTEMPTS;
    if ((v.recheckAttempts ?? 0) >= MAX_ATTEMPTS) return false;
    // an alert-worthy detection took over from the one that was checked: after a non-person, or after a hushed one
    // (asked early, the first close-up can be a fluke while a real person turns up a second later)
    if ((v.checks ?? 1) >= MAX_CHECKS) return false;
    return m.severity === "alert" && !!m.key && !!v.track && v.track !== m.key && (v.checked !== "person" || v.status === "hushed");
  }

  // Verdicts that came in while their moment was still a detection: hand them over again now that it's an alert.
  async function catchUp(moments: Moment[]): Promise<void> {
    for (const [id, at] of notYetAlert) if (now() - at > 600) notYetAlert.delete(id);
    for (const m of moments) {
      if (m.severity !== "alert" || !notYetAlert.has(m.id)) continue;
      notYetAlert.delete(m.id);
      const v = verdictOf(m);
      const cam = cams.get(m.cameraId);
      if (!v || !cam || !o.onVerdict || (v.status !== "verified" && v.status !== "unsure")) continue;
      log(`${cam.id} ${m.id}: now an alert, passing on the ${v.status} verdict`);
      await o.onVerdict(m, cam, v).catch((e) => log(`${cam.id} ${m.id}: notify hook failed: ${e}`));
    }
  }

  // cameras that push come first: their alerts are what someone is waiting on
  const urgent = (m: Moment) => (m.severity === "alert" && cams.get(m.cameraId)?.notify ? 0 : 1);
  let budgetLogged = 0;

  /** One pass. Returns how many moments were checked. */
  async function tick(): Promise<number> {
    if (cams.size === 0) return 0;
    const tried = new Set<string>(); // once per pass (a transient error retries on the next pass)
    let done = 0;
    for (;;) {
      // listed again after every call, so a moment that started meanwhile can go next
      const moments = await o.source.list({ cameras: [...cams.values()], after: now() - (o.lookbackSeconds ?? 6 * 3600), limit: 500 });
      await catchUp(moments);
      const todo = moments
        // only alerts and people: dog visits and passing cars aren't worth a call each
        .filter((m) => (m.end != null || now() - m.start >= (o.waitSeconds ?? 3)) && m.eventIds.length > 0 && cams.has(m.cameraId))
        .filter((m) => (m.severity === "alert" || m.objects[0] === "person") && !isHeard(m)) // alarms, glass, barks: heard, not seen
        .filter((m) => !tried.has(m.id))
        .filter(due)
        .sort((a, b) => urgent(a) - urgent(b) || a.start - b.start);
      if (!todo.length) {
        metrics.verifierBudgetWaiting.set({}, 0);
        return done;
      }
      if (budgetLeft() <= 0) {
        metrics.verifierBudgetWaiting.set({}, todo.length);
        if (now() - budgetLogged >= 60) {
          log(`hourly budget (${o.maxPerHour}) reached; ${todo.length} waiting`);
          budgetLogged = now();
        }
        return done;
      }
      metrics.verifierBudgetWaiting.set({}, 0);
      const m = todo[0];
      tried.add(m.id);
      await verifyOne(m, cams.get(m.cameraId)!, verdictOf(m));
      done++;
    }
  }

  function start(intervalMs = 1_000): () => void {
    let running = false;
    const timer = setInterval(() => {
      if (running) return; // never overlap passes
      running = true;
      tick()
        .catch((err) => log(`pass failed: ${err instanceof Error ? err.message : err}`))
        .finally(() => (running = false));
    }, intervalMs);
    return () => clearInterval(timer);
  }

  return { tick, start };
}
