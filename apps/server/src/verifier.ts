import { retryAt } from "./vision.js";
import { claudeMaySee, type CameraConfig } from "./config.js";
import { forCamera, type ByCamera } from "./claudemodel.js";
import { isTransient, type Describer, type DescribeResult } from "./describer.js";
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
  describer: ByCamera<Describer>; // per camera: claudemodel.ts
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
/** Checks of person tracks the moment's verdict doesn't cover, per moment (on top of MAX_CHECKS). */
export const MAX_PERSON_CHECKS = 3;
/** A person track checked after its moment ended matters only to presence's 30 s hold: none later than this. */
const PERSON_CHECK_AFTER_END_S = 60;

/**
 * Where a person track's own verdict is kept in the verdict store (beside the moments', which are keyed by moment id):
 * a copy of the moment's verdict when its key was that person, or a check of a person under another key (a car that
 * outscored them). Presence reads them (presence.ts `trackVerdict`): a verdict stays with the track Claude looked at,
 * across key changes and app restarts. Nothing pushes on them.
 */
export const trackVerdictId = (track: string) => `track:${track}`;

/** What Claude's `actual` may be for each detector label (services/detect COCO91: "car" is also COCO's motorcycle, bus and
 * truck, "animal" COCO's other animals). Every label the detector gives has a row. Person and car accept each other,
 * as before this rule (PR 87 review): a person on a motorcycle or in a car's open door is still worth the alert, and
 * none were seen in the reference install's 30 days to measure a change on. */
const SAME_KIND: Record<string, readonly string[]> = {
  person: ["person", "car"],
  car: ["car", "person"],
  dog: ["dog"],
  cat: ["cat"],
  animal: ["dog", "cat", "other_animal"],
};

/** The `actual` answers that name a real, live kind of thing. The others (package, object_or_decoration) are vague. */
const REAL_KINDS: ReadonlySet<string> = new Set(["person", "dog", "cat", "other_animal", "car"]);

/** Claude names a real thing of another kind than the label (a dog for a person). Not for vague answers: a motorcycle
 * answered object_or_decoration, or a person carrying a parcel answered package, is still the checked kind. */
export const otherRealKind = (label: string, actual: string | undefined): boolean =>
  !!actual && REAL_KINDS.has(actual) && !(SAME_KIND[label] ?? [label]).includes(actual);

/**
 * A verdict from Claude's answer. An answer of "is_real true, actual dog" for a person track is a real dog, not a
 * person: verified, it would push and count as a person (presence, the doorbell, Home Assistant), so it is hushed
 * (rule 6: listed, never deleted; `actual` keeps what Claude saw). Only a clearly different real kind hushes; a vague
 * `actual` keeps Claude's is_real. Phase-0 re-run (2026-12-07, 144 real, 38 false): Sonnet misses 2 → 4 and lets 10 → 7
 * false ones through, Haiku 2 → 3 and 11 → 9; every extra miss is a dark back-deck figure Claude called a dog.
 */
export function statusOf(label: string, res: Pick<DescribeResult, "is_real" | "actual">): Verdict["status"] {
  if (res.actual === "unclear") return "unsure";
  return res.is_real && !otherRealKind(label, res.actual) ? "verified" : "hushed";
}

/** Hushed only because the real thing is of another kind (is_real true): marked `otherKind` on the verdict, so ignore
 * suggestions can tell it from a plain "not real" hush (a dog Claude says is no person at all, is_real false). */
export const otherKindOf = (label: string, res: Pick<DescribeResult, "is_real" | "actual">): { otherKind?: true } =>
  res.is_real && res.actual !== "unclear" && otherRealKind(label, res.actual) ? { otherKind: true } : {};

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
  function keep(id: string, v: Verdict, alsoAs?: string): void {
    try {
      o.store.set(id, v, alsoAs); // one write for both (the moment's verdict and its track's copy)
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

  async function verifyOne(m: Moment, cam: CameraConfig, prior?: Verdict, idleSince?: number): Promise<void> {
    const id = m.id;
    const describer = forCamera(o.describer, cam);
    calls.push(now());
    const asked = Date.now();
    const recheck = !!prior && prior.status !== "failed";
    const attempts = (prior?.status === "failed" ? (prior.attempts ?? 0) : 0) + 1;
    let input: VerifyInput | null = null;
    try {
      input = await o.source.verifyInput(m);
      if (!input) throw new Error("no snapshot for this moment");
      const res = await describer.describe({ label: input.label, score: input.score, cameraNote: cam.note ?? cam.name.toLowerCase(), frame: input.frame, closeup: input.closeup, ...(input.approach ? { approach: input.approach } : {}) }, idleSince);
      const status = statusOf(input.label, res);
      const checks = (recheck ? (prior.checks ?? 1) : 0) + 1;
      const verdict: Verdict = { status, checked: input.label, actual: res.actual, description: res.description.trim(), model: res.model ?? describer.model, at: now(), attempts, track: input.key, checks, ...otherKindOf(input.label, res) };
      // kept by track too, whatever the label: presence reads a track's verdict after another track takes the key
      // (a hushed car stays hushed on the vehicle sensor, a verified person counts at once)
      keep(id, verdict, trackVerdictId(input.key));
      metrics.verifierChecks.inc({ result: status });
      metrics.verifierLastSuccess.set({}, now());
      // stage timings (measured, not guessed): how long Claude took, and how long after the first sighting it answered
      log(`${cam.id} ${id}: ${input.label} → ${status} (${res.actual}; ${res.model ?? describer.model} ${((Date.now() - asked) / 1000).toFixed(1)} s, ${(now() - m.start).toFixed(1)} s after first sighting)`);
      if (o.onVerdict) await o.onVerdict(m, cam, verdict).catch((e) => log(`${cam.id} ${id}: notify hook failed: ${e}`));
      if (m.severity !== "alert" && status !== "hushed") notYetAlert.set(id, now());
      else notYetAlert.delete(id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (recheck) {
        // a failed re-check keeps the earlier verdict (its description, its hushed or verified state)
        const n = (prior.recheckAttempts ?? 0) + 1;
        const again = isTransient(err) && n < MAX_ATTEMPTS;
        keep(id, { ...prior, retryTrack: input?.key ?? m.key, retryAt: retryAt(err, n, now()), recheckAttempts: again ? n : MAX_ATTEMPTS });
        metrics.verifierChecks.inc({ result: again ? "retry" : "failed" });
        log(`${cam.id} ${id}: re-check ${again ? "hit a transient error, will retry" : "failed, earlier verdict kept"}: ${msg}`);
        return;
      }
      if (isTransient(err) && attempts < MAX_ATTEMPTS) {
        // leave a marker so the attempt counts, but keep it eligible for the next pass
        keep(id, { status: "failed", checked: "", actual: "", description: "", model: describer.model, at: now(), attempts, retryTrack: input?.key ?? m.key, retryAt: retryAt(err, attempts, now()) });
        metrics.verifierChecks.inc({ result: "retry" });
        log(`${cam.id} ${id}: transient error, will retry: ${msg}`);
        return;
      }
      keep(id, { status: "failed", checked: "", actual: "", description: msg.slice(0, 200), model: describer.model, at: now(), attempts: MAX_ATTEMPTS });
      metrics.verifierChecks.inc({ result: "failed" });
      // on a camera Claude checks, no verdict means no push: counted so an alert rule says so (CORE-2)
      if (m.severity === "alert") metrics.verifierUnchecked.inc({ camera: cam.id, reason: input ? "failed" : "no_snapshot" });
      log(`${cam.id} ${id}: failed: ${msg}`);
    }
  }

  // The retry belongs to the picture that failed. A new key must not inherit its cooldown.
  function waiting(m: Moment, v: Verdict) {
    return (v.retryAt ?? 0) > now() && (!v.retryTrack || !m.key || v.retryTrack === m.key);
  }

  /** Does this moment need a (new) check? */
  function due(m: Moment): boolean {
    const v = verdictOf(m);
    if (!v) return true;
    if (waiting(m, v)) return false;
    if (v.status === "failed") return (v.attempts ?? 0) < MAX_ATTEMPTS;
    if ((v.recheckAttempts ?? 0) >= MAX_ATTEMPTS) return false;
    // an alert-worthy detection took over from the one that was checked: after a non-person, or after a hushed one
    // (asked early, the first close-up can be a fluke while a real person turns up a second later)
    if ((v.checks ?? 1) >= MAX_CHECKS) return false;
    return m.severity === "alert" && !!m.key && !!v.track && v.track !== m.key && (v.checked !== "person" || v.status === "hushed");
  }

  /**
   * Person alert tracks the moment's verdict doesn't cover (it's about another track: a car that outscored them, an
   * earlier person, a hushed decoration) and that have no verdict of their own: each checked once, so presence (the Home
   * Assistant person sensor, the doorbell) can turn on at Claude's answer instead of after its 5 s wait. Every one, not
   * only the newest (12-08 15:33 ET: an older person at the door went unchecked while the newer one was asked about).
   * Only while the moment is open or just ended and the track still open or just ended, at most MAX_PERSON_CHECKS per
   * moment, out of the same hourly budget; open tracks first, then oldest first.
   * A person who is the key is left to the moment's check only when that check will run (no verdict yet, or due() asks
   * again): a second person who outscores a verified first one, or one who takes the key after the moment's checks are
   * used up, is never re-checked there, so they get their own (PR 81 fix check, F1).
   */
  function personDue(m: Moment): { track: string; since: number; open: boolean }[] {
    const people = m.alertTracks?.person ?? (m.alertBy?.person ? [{ ...m.alertBy.person, end: null }] : []);
    if (!people.length) return [];
    if (m.end != null && now() - m.end > PERSON_CHECK_AFTER_END_S) return [];
    const v = verdictOf(m);
    const keyCovered = !v || waiting(m, v) || (v.status === "failed" && (v.attempts ?? 0) < MAX_ATTEMPTS) || due(m); // the moment's check will look at its key
    const due_ = people.filter((a) => {
      if (a.end != null && now() - a.end > PERSON_CHECK_AFTER_END_S) return false;
      if (now() - a.since < (o.waitSeconds ?? 3)) return false;
      if (v && v.status !== "failed" && v.track === a.track) return false;
      if (a.track === m.key && keyCovered) return false;
      const own = o.store.get(trackVerdictId(a.track));
      return !own || (own.status === "failed" && (own.retryAt ?? 0) <= now() && (own.attempts ?? 0) < MAX_ATTEMPTS);
    });
    // every extra made counts toward the cap, retries included: a retry keeps its slot and runs, a new track takes
    // only a slot no extra has used
    const used = m.eventIds.filter((t) => o.store.get(trackVerdictId(t))?.extra).length;
    const retrying = due_.filter((a) => o.store.get(trackVerdictId(a.track))?.extra);
    const fresh = due_
      .filter((a) => !retrying.includes(a))
      .sort((a, b) => Number(a.end != null) - Number(b.end != null) || a.since - b.since)
      .slice(0, Math.max(0, MAX_PERSON_CHECKS - used));
    return [...retrying, ...fresh].map((a) => ({ track: a.track, since: a.since, open: a.end == null }));
  }

  async function verifyPerson(m: Moment, cam: CameraConfig, track: string): Promise<void> {
    const vid = trackVerdictId(track);
    const prior = o.store.get(vid);
    const attempts = (prior?.status === "failed" ? (prior.attempts ?? 0) : 0) + 1;
    const describer = forCamera(o.describer, cam);
    calls.push(now());
    const asked = Date.now();
    try {
      const input = await o.source.verifyInput({ ...m, key: track });
      if (!input || input.label !== "person") throw new Error("no snapshot for this person");
      const res = await describer.describe({ label: input.label, score: input.score, cameraNote: cam.note ?? cam.name.toLowerCase(), frame: input.frame, closeup: input.closeup, ...(input.approach ? { approach: input.approach } : {}) });
      const status = statusOf(input.label, res);
      keep(vid, { status, checked: "person", actual: res.actual, description: res.description.trim(), model: res.model ?? describer.model, at: now(), attempts, track, extra: true, ...otherKindOf(input.label, res) });
      metrics.verifierChecks.inc({ result: status });
      metrics.verifierLastSuccess.set({}, now());
      log(`${cam.id} ${m.id}: person ${track} (${track === m.key ? "the key, after its moment's check" : `under ${m.objects[0]} key`}) → ${status} (${res.actual}; ${res.model ?? describer.model} ${((Date.now() - asked) / 1000).toFixed(1)} s)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const again = isTransient(err) && attempts < MAX_ATTEMPTS;
      keep(vid, { status: "failed", checked: "person", actual: "", description: again ? "" : msg.slice(0, 200), model: describer.model, at: now(), retryAt: retryAt(err, attempts, now()), attempts: again ? attempts : MAX_ATTEMPTS, track, extra: true });
      metrics.verifierChecks.inc({ result: again ? "retry" : "failed" });
      log(`${cam.id} ${m.id}: person ${track} ${again ? "hit a transient error, will retry" : "failed"}: ${msg}`);
    }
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

  // Only a clean, empty scan bounds the poll delay for newly visible work.
  // Queue time starts when we actually see a candidate, not at moment start.
  let emptyScan: number | undefined;
  let waitingSince = new Map<string, number>();

  /** One pass. Returns how many moments were checked. */
  async function tick(): Promise<number> {
    if (cams.size === 0) return 0;
    const tried = new Set<string>(); // once per pass (a transient error retries on the next pass)
    let done = 0;
    for (;;) {
      // listed again after every call, so a moment that started meanwhile can go next
      const previousEmpty = emptyScan;
      emptyScan = undefined;
      const scan = performance.now();
      const moments = await o.source.list({ cameras: [...cams.values()], after: now() - (o.lookbackSeconds ?? 6 * 3600), limit: 500 });
      await catchUp(moments);
      const todo: { m: Moment; person?: { track: string; since: number; open: boolean } }[] = moments
        // only alerts and people: dog visits and passing cars aren't worth a call each
        .filter((m) => (m.end != null || now() - m.start >= (o.waitSeconds ?? 3)) && m.eventIds.length > 0 && cams.has(m.cameraId))
        .filter((m) => (m.severity === "alert" || m.objects[0] === "person") && !isHeard(m)) // alarms, glass, barks: heard, not seen
        .filter((m) => !tried.has(m.id))
        .filter(due)
        .map((m) => ({ m }));
      // people the moment's verdict doesn't cover (a car's key): their own check, in the same queue and budget
      for (const m of moments) {
        if (!cams.has(m.cameraId) || isHeard(m)) continue;
        for (const person of personDue(m)) if (!tried.has(trackVerdictId(person.track))) todo.push({ m, person });
      }
      // Moment checks (they decide the push) before a person's own check of the same urgency; among those, a person
      // still in view before one who left (the one at the door is answered inside presence's 5 s wait, PR 88 review),
      // then each from when they turned up, not from their moment's start (an hour-long parked-car moment would
      // otherwise jump ahead of a newer moment's alert)
      const rank = (j: (typeof todo)[number]) => (!j.person ? 0 : j.person.open ? 1 : 2);
      const since = (j: (typeof todo)[number]) => j.person?.since ?? j.m.start;
      todo.sort((a, b) => urgent(a.m) - urgent(b.m) || rank(a) - rank(b) || since(a) - since(b));
      const observed = performance.now();
      const key = (job: (typeof todo)[number]) => job.person ? trackVerdictId(job.person.track) : job.m.id;
      waitingSince = new Map(todo.map(job => [key(job), waitingSince.get(key(job)) ?? observed]));
      if (!todo.length) {
        if (!done) emptyScan = scan;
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
      const { m, person } = todo[0];
      const queue = Math.round(performance.now() - waitingSince.get(key(todo[0]))!);
      log(`queue_ms=${queue} candidates=${todo.length} scan_ms=${Math.round(observed - scan)}`);
      if (person) {
        tried.add(trackVerdictId(person.track));
        await verifyPerson(m, cams.get(m.cameraId)!, person.track);
      } else {
        tried.add(m.id);
        const prior = verdictOf(m);
        const idleSince = !done && !prior && todo.length === 1 ? previousEmpty : undefined;
        await verifyOne(m, cams.get(m.cameraId)!, prior, idleSince);
      }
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
