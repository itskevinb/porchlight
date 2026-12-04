import type { CameraConfig } from "./config.js";
import { HEARD_LABELS, isAlarm, labelRank, type Moment } from "./moments.js";
import type { Verdict } from "./verdicts.js";
import { metrics } from "./metrics.js";
import { isAnimalVerdict } from "./pets.js";
import { clockAt, howLong, type Package } from "./packages.js";

// Phone notifications. On cameras Claude checks, an alert goes out once Claude calls it real (or isn't sure: err
// toward telling); elsewhere straight from the detector (onDetection). Sent on every channel (Web Push, push.ts).
// Hushed moments never notify.

export interface NotifyPayload {
  moment_id: string;
  camera: string;
  camera_name: string;
  label: string;
  status: "verified" | "unsure" | "detected"; // detected = straight from the local detector, not checked by Claude
  title: string;
  message: string;
  image: string; // the moment's snapshot (absolute URL)
  url: string; // where tapping the notification goes (Porchlight's moment page)
  /** The track the push is about (a person who joined a car's moment): its picture, whatever the key becomes. */
  track?: string;
  /**
   * What the push is about, for per-person filters (push.ts `filters`) and enrichers. Set by the batch A modules;
   * absent = unknown, and a filter must then let the push through (never silence on a guess).
   */
  facts?: {
    /** People recognised with confidence (faces.ts), by person id; `all` = every person track in it was matched. */
    people?: { ids: string[]; names: string[]; all: boolean };
    unusual?: boolean;
    /** Known car by name, or null = a car it doesn't know. */
    car?: string | null;
    /** An alert kind other than the camera's plain one. */
    kind?: "loiter" | "line" | "package_reminder" | "animal";
  };
}

/** Rewrites a push before it goes out (names instead of "Person", "unusual" in the text). Errors leave it as it was. */
export type Enricher = (m: Moment, cam: CameraConfig, p: NotifyPayload) => NotifyPayload | Promise<NotifyPayload>;

export interface NotifierOptions {
  /**
   * More channels (Web Push). Each throws if it couldn't deliver (an error with `permanent: true` is not retried), and
   * may resolve to the number of devices it reached: 0 = nobody wanted this one (not a failure, nothing to retry).
   */
  channels?: ((p: NotifyPayload) => Promise<number | void>)[];
  publicUrl?: string; // absent = relative links (the service worker opens them on its own address)
  cooldownSeconds: number;
  maxAgeSeconds?: number; // only moments that started this recently (no backlog bursts after a restart)
  now?: () => number;
  /** The picture for a moment's push. Default: the moment's snapshot on publicUrl. */
  imageFor?: (m: Moment) => string;
  log?: (msg: string) => void;
  /** True when the moment is hushed by an admin's "incorrect" mark or looks like one (feedback.ts): no push. */
  suppress?: (m: Moment) => Promise<boolean>;
  /** True while the camera's pushes are paused because someone is home (pause.ts, pauseWhat "alerts"). Never alarms. */
  paused?: (camera: string) => boolean;
  /** Zone id -> the name an admin gave it (ZoneStore.names), so a plain detector push says "Front steps", not "steps_2". */
  zoneNames?: () => Record<string, string>;
  /** Waits before each retry of a failed send, in seconds (default 5, 15, 45; a retry still obeys age and cooldown). */
  retryDelays?: number[];
  /** Runs a retry later (tests). Default: an unref'd setTimeout. */
  schedule?: (fn: () => void, ms: number) => void;
  /** Run in order on every push before it is sent (batch A: faces, unusual, known cars). */
  enrich?: Enricher[];
  /** The camera a payload is for (enrichers get it). */
  cameraOf?: (id: string) => CameraConfig | undefined;
}

/** Why a push was held back for now, not dropped: the cooldown of an earlier push, or a pause (pause.ts). */
export type Held = "cooldown" | "paused";

/** A send that no retry can fix (every device unsubscribed). */
export const permanent = (msg: string) => Object.assign(new Error(msg), { permanent: true });
const isPermanent = (e: unknown) => !!(e as { permanent?: boolean } | null)?.permanent;

const NOUN: Record<string, string> = {
  person: "Person",
  car: "Car",
  dog: "Dog",
  cat: "Cat",
  animal: "Animal",
  package: "Package",
  glass_break: "Glass breaking",
  dog_bark: "Dog barking",
};

export function createNotifier(o: NotifierOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[notify] ${m}`));
  const lastSent = new Map<string, { at: number; label: string }>(); // per cooldown key: the last push that went out

  /** Send on every channel. Resolves to false when no channel had anyone to send to; throws if every channel failed. */
  async function dispatch(payload: NotifyPayload): Promise<boolean> {
    const sends: Promise<number | void>[] = (o.channels ?? []).map((c) => c(payload));
    if (!sends.length) throw new Error("no notification channel");
    const results = await Promise.allSettled(sends);
    for (const x of results) if (x.status === "rejected") log(`${payload.camera} ${payload.moment_id}: a channel failed: ${x.reason instanceof Error ? x.reason.message : x.reason}`);
    const ok = results.filter((x): x is PromiseFulfilledResult<number | void> => x.status === "fulfilled");
    if (!ok.length) {
      const fails = results.map((x) => (x as PromiseRejectedResult).reason);
      throw fails.every(isPermanent) ? permanent("every channel failed for good") : new Error("every channel failed");
    }
    return ok.some((x) => x.value !== 0);
  }

  /** Hushed by a mark or a look-alike: logged, not pushed. A failing check never blocks an alert. */
  async function quiet(m: Moment): Promise<boolean> {
    if (!o.suppress) return false;
    try {
      if (!(await o.suppress(m))) return false;
      log(`${m.cameraId} ${m.id}: not pushed (marked incorrect, or looks like one)`);
      return true;
    } catch (err) {
      log(`${m.cameraId} ${m.id}: look-alike check failed, pushing anyway: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }

  async function enriched(m: Moment, p: NotifyPayload): Promise<NotifyPayload> {
    const cam = o.cameraOf?.(p.camera);
    if (!cam) return p;
    for (const e of o.enrich ?? []) {
      try {
        p = await e(m, cam, p);
      } catch (err) {
        log(`${p.camera} ${m.id}: an enricher failed, sent without it: ${err instanceof Error ? err.message : err}`);
      }
    }
    return p;
  }

  const base = () => (o.publicUrl ?? "").replace(/\/$/, "");
  const imageFor = o.imageFor ?? ((m: Moment) => `${base()}/api/moments/${encodeURIComponent(m.id)}/snapshot.jpg`);
  const linkFor = (m: Moment) => `${base()}/moments/${encodeURIComponent(m.id)}`;
  const delays = o.retryDelays ?? [5, 15, 45];
  const schedule =
    o.schedule ??
    ((fn: () => void, ms: number) => {
      setTimeout(fn, ms).unref?.();
    });

  /**
   * Cooldown, dispatch, metrics and retries for one push. `key` is the cooldown's (per camera, or its deliveries);
   * `fresh` says whether the push is still worth sending (age). A transient failure is tried again after each of
   * `delays`, while still fresh and nothing else went out for `key` meanwhile, unless what went out was outranked
   * (the car's retry got through first: the person's waits out its cooldown). Returns the payload once sent.
   * `held` hears when the push was only held back for now (a pause, the cooldown): the caller may offer it again
   * later. The pause comes first: a moment during a pause is the pause's, whatever the cooldown says.
   */
  async function sendFor(m: Moment, key: string, payload: NotifyPayload, fresh: () => boolean, note: () => string, attempt = 0, held?: (why: Held) => void): Promise<NotifyPayload | null> {
    const t = now();
    if (o.paused?.(m.cameraId) && !isAlarm(m)) {
      if (held) held("paused");
      else log(`${m.cameraId} ${m.id}: not pushed (paused while someone is home)`);
      return null;
    }
    if (!fresh()) return null;
    const prev = lastSent.get(key);
    const last = prev?.at ?? 0;
    if (t - last < o.cooldownSeconds) {
      held?.("cooldown");
      if (attempt > 0 && prev && labelRank(payload.label) < labelRank(prev.label)) {
        const retry = () => void sendFor(m, key, payload, fresh, note, attempt).catch((e) => log(`${payload.camera} ${m.id}: retry failed: ${e}`));
        schedule(retry, (last + o.cooldownSeconds - t) * 1000);
      }
      return null;
    }
    if (await quiet(m)) return null;
    if (attempt === 0) payload = await enriched(m, payload);
    lastSent.set(key, { at: t, label: payload.label });
    const undo = () => (prev ? lastSent.set(key, prev) : lastSent.delete(key));
    try {
      if (!(await dispatch(payload))) {
        undo(); // nobody wanted it: not a delivery, and the cooldown stays free
        metrics.notifications.inc({ result: "nobody" });
        log(`${payload.camera} ${m.id}: "${payload.title}": no device wanted it`);
        return null;
      }
      metrics.notifications.inc({ result: "sent" });
      log(`${payload.camera} ${m.id}: sent "${payload.title}" (${note()})${attempt ? ` on retry ${attempt}` : ""}`);
      return payload;
    } catch (err) {
      undo(); // let the next one through
      const msg = err instanceof Error ? err.message : String(err);
      if (!isPermanent(err) && attempt < delays.length) {
        metrics.notifications.inc({ result: "retry" });
        log(`${payload.camera} ${m.id}: send failed, trying again in ${delays[attempt]} s: ${msg}`);
        schedule(() => void sendFor(m, key, payload, fresh, note, attempt + 1).catch((e) => log(`${payload.camera} ${m.id}: retry failed: ${e}`)), delays[attempt] * 1000);
      } else {
        metrics.notifications.inc({ result: "failed" });
        log(`${payload.camera} ${m.id}: send failed: ${msg}`);
      }
      return null;
    }
  }

  // A push's age counts from the track it is about (the checked one, else the key), not the moment's first track:
  // in a long moment (kids in the yard, a dog visit) a person who arrives minutes later is still news (CORE-3).
  const since = (m: Moment, track?: string) => (!track || track === m.key ? (m.keyStart ?? m.start) : m.start);
  const young = (from: number) => () => now() - from <= (o.maxAgeSeconds ?? 300);

  async function onVerdict(m: Moment, cam: CameraConfig, v: Verdict): Promise<NotifyPayload | null> {
    if (!cam.notify) return null;
    if (v.status !== "verified" && v.status !== "unsure") return null; // hushed or failed: nothing
    if (m.severity !== "alert") return null;
    if (!cam.notify.labels.includes(v.checked)) return null;
    // Claude called a "person" real but says it's a dog (pets.ts): an animal pushes only if the camera lists it
    if (isAnimalVerdict(v, cam.notify.labels)) {
      log(`${cam.id} ${m.id}: not pushed (Claude says it's ${v.actual}, not a ${v.checked})`);
      return null;
    }
    const what = NOUN[v.checked] ?? v.checked;
    const from = since(m, v.track);
    const payload: NotifyPayload = {
      moment_id: m.id,
      camera: cam.id,
      camera_name: cam.name,
      label: v.checked,
      status: v.status,
      title: `${cam.name}: ${what}`,
      message: v.status === "verified" && v.description ? v.description : `${what} (Claude wasn't sure)`,
      image: imageFor(m),
      url: linkFor(m),
    };
    return sendFor(m, cam.id, payload, young(from), () => `${v.status}; ${(now() - from).toFixed(1)} s after first sighting`);
  }

  /**
   * A package left or taken (deliveries.ts). Own cooldown per camera; needs "package" in the camera's notify labels.
   * `sat`: how long the package that was picked up had been there (packages.ts), when one was open.
   */
  async function onDelivery(m: Moment, cam: CameraConfig, d: { left: boolean; taken: boolean; description: string; sat?: number }) {
    if (!cam.notify?.labels.includes("package") || !(d.left || d.taken)) return null;
    const payload: NotifyPayload = {
      moment_id: m.id,
      camera: cam.id,
      camera_name: cam.name,
      label: "package",
      status: "verified",
      title: `${cam.name}: ${d.left ? "Package delivered" : d.sat !== undefined ? `Package picked up after ${howLong(d.sat)}` : "Package picked up"}`,
      message: d.description || (d.left ? "A package was left." : "A package was taken."),
      image: imageFor(m),
      url: linkFor(m),
    };
    // an old visit (catch-up after a restart): recorded, not pushed
    return sendFor(m, `${cam.id}:delivery`, payload, () => now() - (m.end ?? now()) <= 600, () => "delivery");
  }

  /**
   * Packages left today and still there in the evening (deliveries.ts reminder; Claude checked each one). One push per
   * camera, on its own cooldown; sent only while the evening window is open (2 h).
   */
  async function onPackageReminder(m: Moment, cam: CameraConfig, pkgs: Package[], timeZone: string) {
    if (!cam.notify?.labels.includes("package") || !pkgs.length) return null;
    const t = now();
    const when = pkgs.map((p) => clockAt(p.since, timeZone)).join(", ");
    const what = pkgs.length === 1 ? "Package still there" : `${pkgs.length} packages still there`;
    const said = pkgs.length === 1 && pkgs[0].description ? ` ${pkgs[0].description}` : "";
    return send(
      m,
      {
        moment_id: m.id,
        camera: cam.id,
        camera_name: cam.name,
        label: "package",
        status: "verified",
        title: `${cam.name}: ${what}`,
        message: `Left at ${when}.${said}`,
        facts: { kind: "package_reminder" },
      },
      { key: `${cam.id}:package_reminder`, from: t, maxAge: 2 * 3600, note: `package reminder (${pkgs.length})` },
    );
  }

  /**
   * An alert on a camera Claude doesn't check (localalerts.ts): same cooldown and age rules, plainly labelled. `held`
   * hears when it was held back only for now (cooldown or a pause), so localalerts offers it again (5.4).
   */
  async function onDetection(m: Moment, cam: CameraConfig, label: string, held?: (why: Held) => void): Promise<NotifyPayload | null> {
    if (!cam.notify?.labels.includes(label) || m.severity !== "alert") return null;
    const what = NOUN[label] ?? label;
    // about the label's own alert track: a person who joins a car's moment minutes later is news from when they came
    const by = m.alertBy?.[label];
    const from = by ? by.since : since(m);
    const names = o.zoneNames?.() ?? {};
    const where = (by?.zones ?? m.zones).map((z) => names[z] ?? z.replace(/_/g, " ")); // names as titleFor gives them (CORE-19)
    const payload: NotifyPayload = {
      moment_id: m.id,
      camera: cam.id,
      camera_name: cam.name,
      label,
      status: "detected",
      title: `${cam.name}: ${what}`,
      // a sound has no place in the picture: "heard", never a zone
      message: HEARD_LABELS.has(label) ? `${what} heard by the camera's microphone` : where.length ? `${what} in ${where.join(", ")}` : `${what} seen`,
      image: imageFor(m),
      url: linkFor(m),
      ...(by ? { track: by.track } : {}), // pinned: the key can change after the push (a car's end record outscores)
    };
    // A sound has its own cooldown: a bark push never holds back a person push right after it, nor a person glass.
    const key = HEARD_LABELS.has(label) ? `${cam.id}:${label}` : cam.id;
    return sendFor(m, key, payload, young(from), () => `detector; ${(now() - from).toFixed(1)} s after first sighting`, 0, held);
  }

  /**
   * Any other alert kind (loitering, a line crossed, a package still there): same channels, enrichers, look-alike check
   * and retries. `key` is its own cooldown ("<camera>:loiter"); `maxAge` seconds since `from` it is still worth sending.
   */
  async function send(m: Moment, payload: Omit<NotifyPayload, "image" | "url"> & Partial<Pick<NotifyPayload, "image" | "url">>, opts: { key: string; from: number; maxAge: number; note: string }) {
    const full: NotifyPayload = { image: imageFor(m), url: linkFor(m), ...payload };
    return sendFor(m, opts.key, full, () => now() - opts.from <= opts.maxAge, () => opts.note);
  }

  return { onVerdict, onDelivery, onPackageReminder, onDetection, send, imageFor, linkFor };
}
