import { SOL, solRoute } from "./vision.js";
import { readFileSync, rmSync, statfsSync } from "node:fs";
import path from "node:path";
import { claudeMaySee, loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { watchNetwork } from "./netwatch.js";
import { ShareStore } from "./shares.js";
import { homeNet } from "./homenet.js";
import { DeletedStore, eraseBacklog, eraseQueued, queueErase, withoutDeleted } from "./deleted.js";
import { VerdictStore } from "./verdicts.js";
import { claudeDescriber, claudeMatcher } from "./describer.js";
import { checkModelsUntilAnswered, modelsInUse, modelsLine, perCamera, strayOverrides } from "./claudemodel.js";
import Anthropic from "@anthropic-ai/sdk";
import { createWatcher, WatchStore, watchRoutes } from "./watches.js";
import { createRecap, RecapStore } from "./recap.js";
import { createVerifier, trackVerdictId } from "./verifier.js";
import { createNotifier } from "./notifier.js";
import { claudeAsker, createAsk } from "./asker.js";
import { searchClient } from "./search.js";
import { FaceService } from "./faces.js";
import { familiarRoutes, familyFilter, FamilyStore, namesEnricher } from "./familiar.js";
import { History } from "./history.js";
import { detectorSource } from "./source.js";
import { ReviewedStore } from "./reviewed.js";
import { ZoneStore } from "./zones.js";
import { EventLog, MergedLog } from "./eventlog.js";
import { createAlarmAlerts } from "./alarms.js";
import { createAim } from "./aim.js";
import { createHealth, type Go2rtcStreams } from "./health.js";
import { homekitRoutes } from "./homekit.js";
import { createFeedback, FeedbackStore } from "./feedback.js";
import { createSuggestions, SuggestionStore } from "./suggest.js";
import { claudeDeliveryJudge, createDeliveryChecker, DeliveryStore, STAY_KEEP_AFTER_DAYS, stayStop } from "./deliveries.js";
import { PackageTracker } from "./packages.js";
import { cutClip, recordingFrame, frameWhenIdle, setClipMasks } from "./clips.js";
import { privacyPolygons } from "./privacy.js";
import { offsiteFromConfig, OffsiteStore, offStatus, type Offsite, type OffsiteStatus } from "./offsite.js";
import { StarStore } from "./stars.js";
import type { Request } from "express";
import { AuthStore, camerasFor, readCookie, setCookieName } from "./auth.js";
import { isAdmin } from "./admin.js";
import { AddedStore, cameraSetupRoutes } from "./camerasetup.js";
import { applyFiles, applyPathsFromEnv, writeStatus } from "./apply.js";
import { SiteStore, siteRoutes, validTimeZone, type StorageInfo } from "./site.js";
import { createLocalAlerts } from "./localalerts.js";
import { createLoiter } from "./loiter.js";
import { createUpgradeHandler } from "./upgrade.js";
import { createPush, PushStore } from "./push.js";
import { createApnsSender, readApnsKey, withTopic } from "./apns.js";
import { createLiveActivities } from "./liveactivity.js";
import { metrics } from "./metrics.js";
import { createPause } from "./pause.js";
import { AuditLog, auditRoutes, noAudit, upgradeAddress, type AuditFn } from "./audit.js";
import { createUnusual, UnusualStore } from "./unusual.js";
import { createPresence } from "./presence.js";
import { readPause } from "./health.js";
import { createHomeAssistant, type HomeAssistant } from "./homeassistant.js";
import { createDoorbell, doorbellPlan } from "./doorbell.js";
import { apiKeyRoutes, ApiKeyStore } from "./apikeys.js";
import { apiV1 } from "./apiv1.js";
import { ALARM_LABELS, HEARD_LABELS, type Moment } from "./moments.js";

// Container installs (PORCHLIGHT_APPLY=inline): no root helper and no systemd, so the app merges the added cameras into
// the config itself, at start and after every camera change (a systemd install does this as root in its apply script).
const inlineApply = process.env.PORCHLIGHT_APPLY === "inline" ? applyPathsFromEnv() : null;
if (inlineApply) {
  try {
    console.log(`apply: ${JSON.stringify(applyFiles(inlineApply))}`);
  } catch (e) {
    console.error(`apply refused at start, using the last good config: ${e instanceof Error ? e.message : e}`);
  }
}
const config = loadConfig();
// Where alert links, pictures and recaps point: notify.publicUrl, else auth.publicUrl, else nothing = links relative to
// the address each phone subscribed on (a Docker install on the LAN, whose starter sets neither).
const notifyUrl = config.notify?.publicUrl ?? config.auth?.publicUrl;
// Docker (compose: app shares go2rtc's network): leave a dead namespace so the restart policy rejoins the live one (netwatch.ts)
const exitWithoutNetwork = Number(process.env.PORCHLIGHT_EXIT_WITHOUT_NETWORK);
if (exitWithoutNetwork > 0) watchNetwork(exitWithoutNetwork);
// Settings → This install (site.ts): the time zone chosen in the app wins over the config's.
const site = new SiteStore(config.stateDir);
const siteTz = site.read().timeZone;
if (siteTz && validTimeZone(siteTz)) config.ask.timeZone = siteTz;
if (config.auth) setCookieName(config.auth.cookie);
// Family apps signing in with these accounts: each one's token comes from its credential, never the config file.
for (const p of config.auth?.peers ?? []) {
  p.token = credential(`PEER_${p.name.toUpperCase().replace(/-/g, "_")}`) ?? undefined;
  console.log(`sign-in peer ${p.name}: ${p.token ? "on" : `off (no PEER_${p.name.toUpperCase().replace(/-/g, "_")} credential)`}`);
}
const auth = config.auth ? new AuthStore(path.join(config.stateDir, "auth.json")) : undefined;
// Audit log (audit.ts): one `audit` fn for every part that records (sign-in, watching, settings, shares)
const auditLog = config.audit.enabled
  ? new AuditLog({ dir: path.join(config.stateDir, "audit"), days: config.audit.days, maxBytesPerDay: config.audit.maxMBPerDay * 1024 * 1024 })
  : null;
auditLog?.start();
const audit: AuditFn = auditLog?.record ?? noAudit;
const admin = (req: Request) => isAdmin(auth, req); // the one admin rule (admin.ts), for the settings routers
const verdicts = new VerdictStore(path.join(config.stateDir, "verdicts.json"));
const deliveries = new DeliveryStore(path.join(config.stateDir, "deliveries"));
// package pictures stay past the pairs' 90 days until STAY_KEEP_AFTER_DAYS after the last camera's `until`, so the
// months of collecting can be copied off before any of it goes (deploy/README.md, "Package pictures")
deliveries.keepStayUntil = Math.max(0, ...config.cameras.map((c) => (c.packageFrames ? stayStop(c.packageFrames.until) + STAY_KEEP_AFTER_DAYS * 86400 : 0)));
// Open packages, worked out from the delivery checks (packages.ts). Checks stored before 2026-12 name no camera: they
// were all the one deliveries camera's.
const deliveryCamIds = config.cameras.filter((c) => c.deliveries).map((c) => c.id);
const packages = new PackageTracker(deliveries, path.join(config.stateDir, "deliveries"), deliveryCamIds.length === 1 ? deliveryCamIds[0] : undefined);
const zones = new ZoneStore(path.join(config.stateDir, "zones.json"));
// Privacy zones are burnt into every clip and frame cut from the recordings (clips.ts); cameras without any keep the copy
setClipMasks((camera) => privacyPolygons(zones.get(camera)));
// What the detector saw, plus smoke / CO alarms (porchlight-sound) and glass / barks (porchlight-heard) the cameras heard
// (services/sound), read as one log.
// Deleted moments (deleted.ts) are left out of every read of the event logs.
const deletedStore = new DeletedStore(path.join(config.stateDir, "deleted.json"));
const eventLog = withoutDeleted(new MergedLog(new EventLog(config.detectDir), new EventLog(config.soundDir), new EventLog(config.heardDir)), deletedStore);
const eraseRoots = { recordingsDir: config.recordingsDir, detectDir: config.detectDir, soundDir: config.soundDir, heardDir: config.heardDir, cameras: new Set(config.cameras.map((c) => c.id)) };
// Docker: every service shares the volumes, so the app erases itself. systemd: porchlight-erase.path runs erase-cli.js.
const eraseNow = process.env.PORCHLIGHT_APPLY === "inline";
if (eraseNow) eraseQueued(config.stateDir, eraseRoots); // anything left from before a restart
eraseBacklog(config.stateDir);
setInterval(() => eraseBacklog(config.stateDir), 60_000).unref(); // for PorchlightEraseStuck / PorchlightEraseRefused
const source = detectorSource({ config, zones, log: eventLog, hushedTrack: (t) => verdicts.get(trackVerdictId(t))?.status === "hushed", reviewed: new ReviewedStore(path.join(config.stateDir, "reviewed.json")) });

/**
 * Container installs: apply a camera change in-process. go2rtc reloads through its own restart endpoint (it re-execs
 * with the same config files); the detector and recorder follow the config file themselves; the app exits and the
 * container's restart policy starts it with the new cameras.
 */
async function applyInline(P: ReturnType<typeof applyPathsFromEnv>) {
  let rev = "0";
  try {
    const r = applyFiles(P);
    rev = String(r.revision);
    const restarted: string[] = [];
    if (r.changed.some((c) => c === "go2rtc" || c.startsWith("login:"))) {
      await fetch(`${config.go2rtcUrl}/api/restart`, { method: "POST", signal: AbortSignal.timeout(5000) }).catch(() => {});
      restarted.push("go2rtc");
    }
    if (r.changed.includes("config")) restarted.push("app");
    writeStatus(P, [rev, "ok", "", ...restarted]);
    console.log(`apply: revision ${rev}, ${JSON.stringify(r.changed)}`);
    if (r.changed.includes("config")) setTimeout(() => process.exit(0), 500);
  } catch (e) {
    writeStatus(P, [rev, "fail", e instanceof Error ? e.message : String(e)]);
  }
}

/** Settings → This install → Storage: the upkeep's usage report plus each camera's retention from the config. */
function storageInfo(): StorageInfo {
  let rep: { at?: number; size?: number; avail?: number; cameras?: Record<string, { bytes: number; oldest: number | null }> } = {};
  try {
    rep = JSON.parse(readFileSync(process.env.PORCHLIGHT_STORAGE_STATE ?? path.join(config.stateDir, "storage.json"), "utf8"));
  } catch {
    /* not written yet (first 10 minutes) */
  }
  let live: { size: number; avail: number } | null = null;
  try {
    const s = statfsSync(config.recordingsDir);
    live = { size: s.blocks * s.bsize, avail: s.bavail * s.bsize };
  } catch {
    /* no recordings folder yet */
  }
  const limit = site.read().storage?.maxUsePercent;
  return {
    dir: config.recordingsDir,
    where: process.env.PORCHLIGHT_RECORDINGS_LABEL || null,
    size: live?.size ?? rep.size ?? null,
    avail: live?.avail ?? rep.avail ?? null,
    at: rep.at ?? null,
    maxUsePercent: limit ?? 90,
    cameras: config.cameras.map((c) => ({
      id: c.id,
      name: c.name,
      bytes: rep.cameras?.[c.id]?.bytes ?? null,
      oldest: rep.cameras?.[c.id]?.oldest ?? null,
      days: c.record?.days ?? null,
      eventsOnly: !!c.record?.eventsOnly,
    })),
  };
}

// Secrets: systemd LoadCredential (the reference install) or the environment (dev).
function credential(name: string): string | null {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (dir) {
    try {
      return readFileSync(path.join(dir, name), "utf8").trim() || null;
    } catch {
      /* fall through */
    }
  }
  return process.env[name]?.trim() || null;
}

// Claude: a server-side credential (reference install: systemd; Docker: the ANTHROPIC_API_KEY env var) or the key saved in the app.
const serverKey = credential("ANTHROPIC_API_KEY");
const key = serverKey ?? site.key();
// Preserve the existing picture-check gates, including disabling checks by removing the Claude key.
const solKey = solRoute(config.visionPrimary, () => credential("OPENAI_API_KEY"));
// History of what happened (history.ts): a SQLite file next to the other state, an index rebuilt from the files.
const history = new History(path.join(config.stateDir, "history.db"));
// Face recognition lives in the search service; only polled when a camera has it on.
const faceService = config.cameras.some((c) => c.faces) ? new FaceService(config.search?.url ?? "http://127.0.0.1:8092") : undefined;
const facesReady = faceService?.start();
// Familiar faces in alerts (familiar.ts): who admins marked family, and who doesn't want alerts for family alone.
const familyStore = faceService ? new FamilyStore(path.join(config.stateDir, "family.json")) : null;
// Unusual for this time (unusual.ts): learnt from the history, rebuilt every 15 minutes. Absent from the config = off.
const unusual = config.unusual
  ? createUnusual({ settings: config.unusual, timeZone: config.ask.timeZone, cameras: config.cameras, sightings: (after) => history.sightings(after), store: new UnusualStore(path.join(config.stateDir, "unusual.json")),
      // where Claude checks, only what it checked as real teaches the model (unchecked night detections are decorations)
      checkedOnly: key && config.claude.maxPerHour > 0 ? config.cameras.filter(claudeMaySee).map((c) => c.id) : [] })
  : null;
unusual?.start();
console.log(unusual ? `unusual-for-this-time on (${config.unusual!.windowDays} days, score ${config.unusual!.minScore})` : "unusual-for-this-time off");
// Web Push straight to the app: needs accounts (who gets what) and the public URL (VAPID subject, image links).
// A damaged push.json is left alone (new keys would cut off every phone): the app runs without pushes and says so.
function openPushStore(): PushStore | null {
  try {
    return new PushStore(path.join(config.stateDir, "push.json"));
  } catch (err) {
    console.error(`PUSH OFF: ${err instanceof Error ? err.message : err}`);
    metrics.pushStoreBroken.set({}, 1);
    return null;
  }
}
const pushStore = auth && config.notify ? openPushStore() : null;
// Alerts to the iPhone app (APNs): needs notify.apns in the config and the team's .p8 key as the credential APNS_KEY.
function apnsSender() {
  const a = config.notify?.apns;
  if (!a) return undefined;
  const pem = credential("APNS_KEY");
  if (!pem) {
    console.log("app alerts off (no APNS_KEY credential)");
    return undefined;
  }
  try {
    const sender = createApnsSender({ key: readApnsKey(pem), keyId: a.keyId, teamId: a.teamId });
    console.log(`app alerts on (APNs key ${a.keyId}${a.critical ? ", critical alarms" : ""})`);
    return { send: withTopic(sender, a.topic), critical: a.critical }; // a Live Activity push names its own topic
  } catch (err) {
    console.error(`app alerts off: ${err instanceof Error ? err.message : err}`);
    return undefined;
  }
}
const apns = pushStore && auth && config.notify ? apnsSender() : undefined;
const push =
  pushStore && auth && config.notify
    ? createPush({ phoneEnabled: config.api?.enabled, store: pushStore, auth, cameras: config.cameras.map((c) => c.id), publicUrl: notifyUrl, timeZone: config.ask.timeZone, apns,
        // a test push shows the newest finished moment (its clip is complete)
        latestMoment: async (seen) => {
          const m = (await source.list({ limit: 20, cameras: config.cameras.filter((c) => seen.has(c.id)) })).find((x) => x.end !== null);
          return m && { id: m.id, camera: m.cameraId };
        },
        filters: [...(familyStore ? [familyFilter(familyStore)] : []), ...(unusual ? [unusual.filter] : [])],
      })
    : null;

// "Someone is at the door" Live Activity on the app (liveactivity.ts): only notify.liveActivity's cameras, only iPhones
// that turned it on, only alerts their person gets anyway.
const liveCfg = config.notify?.liveActivity;
const live =
  push && pushStore && auth && liveCfg && config.notify?.apns
    ? createLiveActivities({ store: pushStore, auth, cameras: config.cameras, enabled: liveCfg.cameras, minutes: liveCfg.minutes, topic: config.notify.apns.topic, apns, wants: push.wantsAlert, source })
    : null;
live?.start();
console.log(live ? `door Live Activity on for ${liveCfg!.cameras.join(", ")} (${liveCfg!.minutes} min max${apns ? "" : ", but no APNs key"})` : "door Live Activity off");

// Cameras paused while their people are home (pause.ts): the detector and the recorder upkeep read pause.json; an
// alerts-only pause (pauseWhat "alerts") is read here, by the notifier and alerts in your words. With /api/v1 on, keys
// with the pause scope can also pause a camera for a while (timed pauses, same file).
const pause = config.cameras.some((c) => c.pauseWhenHome.length) || config.api?.enabled
  ? createPause({
      file: process.env.PORCHLIGHT_PAUSE ?? path.join(config.stateDir, "pause.json"),
      cameras: config.cameras,
      presenceOf: (name) => {
        const u = auth?.users().find((x) => x.name === name);
        return u ? pushStore?.data.presence[u.id]?.state : undefined;
      },
    })
  : null;
if (pause) {
  pause.tick();
  setInterval(() => pause.tick(), 15_000).unref();
}

// Camera moved / covered (aim.ts; the checking is services/aim): admins are told, zones can follow the camera.
const aim = createAim({
  dir: config.aimDir,
  requests: path.join(config.stateDir, "aim-requests"),
  cameras: config.cameras,
  zones,
  auth: auth ?? undefined,
  notify: push ? (userId, p) => push.sendTo(userId, p, "always") : undefined,
  publicUrl: notifyUrl,
});
aim.start();

// Camera health (health.ts): stream, recording, aim and sharpness per camera; pushes for offline / blurry only with
// health.alerts on. Reads go2rtc's localhost stream counters, never a camera (rule 1).
const health = createHealth({
  cameras: config.cameras,
  recordingsDir: config.recordingsDir,
  aimDir: config.aimDir,
  pauseFile: process.env.PORCHLIGHT_PAUSE ?? path.join(config.stateDir, "pause.json"),
  streams: async () => {
    const r = await fetch(`${config.go2rtcUrl}/api/streams`, { signal: AbortSignal.timeout(5000) });
    return r.ok ? ((await r.json()) as Go2rtcStreams) : null;
  },
  alerts: config.health.alerts,
  auth: auth ?? undefined,
  notify: push ? (userId, p) => push.sendTo(userId, p, "always") : undefined,
  publicUrl: notifyUrl,
});
health.start();

// Ignore-area suggestions (suggest.ts): the same spot hushed again and again → admins asked to add an ignore area.
const suggestions = createSuggestions({
  store: new SuggestionStore(path.join(config.stateDir, "ignore-suggestions.json")),
  log: eventLog,
  verdicts,
  zones,
  cameras: config.cameras,
  snapDir: path.join(config.detectDir, "snapshots"),
  auth: auth ?? undefined,
  notify: push ? (userId, p) => push.sendTo(userId, p, "always") : undefined,
  publicUrl: notifyUrl,
  timeZone: config.ask.timeZone,
});
suggestions.start();

// Alerts described in words (watches.ts): each person's own phrases, matched by CLIP, confirmed by Claude outdoors.
const search = searchClient(config.search?.url ?? "http://127.0.0.1:8092");

// Mark incorrect (feedback.ts): an admin's mark hushes the moment and its look-alikes (no push).
const feedback = createFeedback({ store: new FeedbackStore(path.join(config.stateDir, "feedback.json")), source, search });
feedback.start(config.cameras);
const claudeOn = !!key && config.claude.maxPerHour > 0;
const watchStore = auth && push ? new WatchStore(path.join(config.stateDir, "watches.json")) : null;
const watcher =
  watchStore && auth && push && config.notify
    ? createWatcher({
        store: watchStore,
        cameras: config.cameras,
        source,
        search,
        // a removed account's alerts watch nothing (camerasFor reads no user as all cameras), FEAT-11
        visible: (userId) => {
          const u = auth.user(userId);
          return u ? camerasFor(u, config.cameras.map((c) => c.id)) : new Set<string>();
        },
        matcher: claudeOn ? perCamera(config.claude, (model) => claudeMatcher(key!, model, solKey)) : undefined,
        // paused while someone is home (pause.ts, alerts-only): no alert in your words for that camera either
        deliver: (userId, p, when) => (pause?.alertsPaused(p.camera) ? Promise.resolve(false) : push.sendTo(userId, p, when)),
        publicUrl: notifyUrl,
      })
    : null;
watcher?.start();
const watchRouter =
  watchStore && auth
    ? watchRoutes({
        store: watchStore,
        cameras: config.cameras,
        source,
        search,
        confirmed: new Set(claudeOn ? config.cameras.filter((c) => c.describe).map((c) => c.id) : []),
        watcher: watcher ?? undefined,
        decorate: (m) => {
          const v = verdicts.get(m.id);
          return v && (v.status === "verified" || v.status === "hushed" || v.status === "unsure") ? { ...m, verdict: { status: v.status, actual: v.actual, description: v.description } } : m;
        },
      })
    : null;

// Off-site copies of important clips (offsite.ts): outdoor recorded cameras, to the S3 bucket in the config. A B2 key
// restricted to one bucket needs no more than "offsite": {} (endpoint, bucket and prefix come from the key).
const stars = new StarStore(path.join(config.stateDir, "stars.json"));
let offsiteOn: Offsite | undefined;
let offsiteStatus: () => OffsiteStatus = () => offStatus("starting", config.offsite);
async function startOffsite(): Promise<void> {
  const s = await offsiteFromConfig({
    cfg: config.offsite,
    cameras: config.cameras,
    keyId: credential("OFFSITE_KEY_ID"),
    key: credential("OFFSITE_KEY"),
    source,
    store: () => new OffsiteStore(path.join(config.stateDir, "offsite.json")),
    clip: (cam, start, end) => cutClip(path.join(config.recordingsDir, cam.id), cam.id, start, end),
    uploaded: (file) => rmSync(file, { force: true }),
    timeZone: config.ask.timeZone,
    stars,
  });
  offsiteStatus = s.status;
  offsiteOn = s.offsite ?? undefined;
  offsiteOn?.start();
}
// B2 unreachable at start: try again every 10 minutes (the copies catch up on a day of alerts)
const tryOffsite = () =>
  startOffsite().catch((err) => {
    const why = err instanceof Error ? err.message : String(err);
    console.error(`off-site copies not started, again in 10 min: ${why}`);
    offsiteStatus = () => offStatus(`not started: ${why}; trying again every 10 minutes`, config.offsite);
    setTimeout(tryOffsite, 10 * 60_000).unref();
  });
void tryOffsite();

// Loitering (loiter.ts): cameras with a loiter block. The flag on moments always; the push once the notifier is up.
const loiter = createLoiter({
  cameras: config.cameras,
  trackLog: eventLog,
  source,
  verdictOf: (m) => verdicts.get(m.id) ?? m.eventIds.map((id) => verdicts.get(id)).find((v) => v),
  claudeChecks: (c) => !!key && config.claude.maxPerHour > 0 && claudeMaySee(c),
});

// Daily recap (recap.ts): each person's evening push and the /recap timeline; off until a person turns it on.
// Its moments come from createApp (below), decorated as the API hands them out.
let momentsBetween: ReturnType<typeof createApp>["momentsBetween"] | undefined;
const recap = createRecap({
  unusualOn: () => !!unusual,
  store: new RecapStore(path.join(config.stateDir, "recap.json")),
  auth,
  cameras: config.cameras,
  timeZone: config.ask.timeZone,
  moments: (after, before, allowed) => (momentsBetween ? momentsBetween(after, before, allowed) : Promise.resolve([])),
  send: push ? push.sendNotice : undefined,
  publicUrl: notifyUrl,
});

// Who is at each camera now (presence.ts): for Home Assistant (mqtt), /api/v1 (api) and the doorbell, only when one of them is on.
// Claude-gated: a moment Claude will check waits for its verdict (verifyTimeoutSeconds at most); a hushed one never counts.
let checkedMoments: ((after: number, before: number) => Promise<Moment[]>) | undefined;
const pauseFile = process.env.PORCHLIGHT_PAUSE ?? path.join(config.stateDir, "pause.json");
const presence =
  config.mqtt || config.api?.enabled || config.doorbell
    ? createPresence({
        cameras: config.cameras,
        zones,
        tracks: (after, before) => eventLog.tracks(after, before),
        moments: (after, before) => (checkedMoments ? checkedMoments(after, before) : Promise.resolve([])),
        claudeChecks: (c) => claudeOn && claudeMaySee(c),
        trackVerdict: (id) => {
          const v = verdicts.get(trackVerdictId(id));
          return v && v.status !== "failed" ? v.status : undefined;
        },
        health: () => health.rows(),
        paused: () => readPause(pauseFile, Date.now() / 1000),
        holdSeconds: config.presence.holdSeconds,
        verifyTimeoutSeconds: config.presence.verifyTimeoutSeconds,
      })
    : null;
// API keys and /api/v1 (apikeys.ts, apiv1.ts): off unless api.enabled
if (push && apns && config.api?.enabled) {
  setInterval(() => void push.phone.nudge().catch(() => console.error("phone nudge failed")), 60_000).unref();
}
const apiKeys = config.api?.enabled ? new ApiKeyStore(path.join(config.stateDir, "api-keys.json")) : null;
let homeAssistant: HomeAssistant | null = null;

const { app, canWatch, originOk, syncHistory, cameraOf, momentsBetween: appMoments, checkedMoments: appChecked } = createApp({
  config,
  source,
  verdicts,
  decorators: [loiter.decorate, (m) => packages.decorate(m), ...(unusual ? [unusual.decorate] : [])],
  makeAsk: key && config.ask.maxPerHour > 0
    ? (moments, look, history, maxPerHour) =>
        createAsk({
          look,
          history,
          asker: claudeAsker(key, config.ask.model),
          cameras: config.cameras,
          moments,
          days: config.ask.days,
          maxLines: config.ask.maxLines,
          maxPerHour: maxPerHour ?? config.ask.maxPerHour,
          timeZone: config.ask.timeZone,
        })
    : undefined,
  zones,
  deliveries,
  search,
  auth,
  push: push && pushStore ? { store: pushStore, router: push.router, report: push.report } : undefined,
  setup: {
  ...(familyStore && faceService
    ? { "/api/familiar": familiarRoutes({ store: familyStore, isAdmin: admin, people: () => faceService.people(), names: config.faceAlerts.names }) }
    : {}),
  // Settings → Cameras: writes cameras.json; a systemd install's root path unit (or the app itself in Docker) applies it
  "/api/setup/cameras": cameraSetupRoutes({
    store: new AddedStore(config.stateDir),
    cameras: () => config.cameras,
    baseIds: new Set(config.cameras.map((c) => c.id)),
    go2rtcStreams: async () => {
      const r = await fetch(`${config.go2rtcUrl}/api/streams`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error(`go2rtc answered ${r.status}`);
      return (await r.json()) as Record<string, { producers?: { url?: string }[] }>;
    },
    isAdmin: admin,
    afterWrite: inlineApply ? () => applyInline(inlineApply) : undefined,
    freeBytes: () => {
      try {
        const s = statfsSync(config.recordingsDir);
        return s.bavail * s.bsize;
      } catch {
        return null;
      }
    },
  }),
  ...(watchRouter ? { "/api/watches": watchRouter } : {}),
  "/api/recap": recap.router,
  ...(unusual && auth ? { "/api/unusual": unusual.router() } : {}),
  ...(live ? { "/api/push/apns/liveactivity": live.router } : {}),
  "/api/aim": aim.router,
  "/api/camera-health": health.router, // everyone signed in, for the cameras they see (checked inside)
  "/api/ignore-suggestions": suggestions.router,
  // Settings → Apple Home: pairing status, setup code + QR, reset pairing and rename (go2rtc's own API, localhost only)
  "/api/homekit": homekitRoutes({
    go2rtcUrl: config.go2rtcUrl,
    cameras: () => config.cameras,
    backupDir: path.join(config.stateDir, "homekit-backups"),
    isAdmin: admin,
  }),
  "/api/setup/site": siteRoutes({
    store: site,
    storage: () => storageInfo(),
    isAdmin: admin,
    timeZone: config.ask.timeZone,
    vision: claudeOn && config.cameras.some(claudeMaySee) ? (solKey ? config.visionPrimary : "claude") : "off",
    claude: serverKey ? "server" : key ? "app" : null,
  }),
  // Settings → Audit log (admins)
  ...(auditLog ? { "/api/audit": auditRoutes(auditLog, admin) } : {}),
  // Settings → API and Home Assistant (admins): API keys, and the Home Assistant link's state
  ...(presence
    ? {
        "/api/setup/api-keys": apiKeyRoutes({
          store: apiKeys,
          phone: push?.phone,
          isAdmin: admin,
          cameras: () => config.cameras.map((c) => ({ id: c.id, name: c.name })),
          status: () => ({ api: !!apiKeys, homeAssistant: homeAssistant?.status() ?? (config.mqtt ? { mode: "off", why: mqttOff } : null) }),
        }),
      }
    : {}),
  },
  v1: apiKeys && presence
    ? apiV1({
        phone: push?.phone.read,
        store: apiKeys,
        presence,
        cameras: config.cameras,
        audit,
        recordingsDir: config.recordingsDir,
        timeZone: config.ask.timeZone,
        publicUrl: notifyUrl,
        pause: pause ?? undefined,
        unusualOn: () => !!unusual,
      })
    : undefined,
  homeAssistant: !!config.mqtt,
  audit,
  faces: faceService,
  history,
  feedback,
  offsite: { of: (id) => offsiteOn?.of(id), status: () => offsiteStatus() },
  stars,
  home: homeNet(),
  deletes: {
    store: deletedStore,
    erase: (r) => {
      queueErase(config.stateDir, r);
      if (eraseNow) eraseQueued(config.stateDir, eraseRoots);
    },
    forgetOffsite: (id) => offsiteOn?.forget(id),
  },
  shares: config.shares?.enabled ? { store: new ShareStore(path.join(config.stateDir, "shares.json")) } : undefined,
});
momentsBetween = appMoments;
checkedMoments = appChecked;
recap.start();
// Presence starts once the moments are there; Home Assistant connects after its first pass (state rebuilt, then "online")
let mqttOff = "starting";
if (presence) {
  const { ready } = presence.start();
  const mqttPassword = credential("MQTT_PASSWORD");
  if (config.mqtt && !mqttPassword) {
    mqttOff = "no MQTT_PASSWORD credential";
    console.log(`home assistant link off (${mqttOff})`);
  } else if (config.mqtt) {
    homeAssistant = createHomeAssistant({
      presence,
      cameras: config.cameras.filter((c) => c.detect && (!config.mqtt!.cameras || config.mqtt!.cameras.includes(c.id))),
      url: config.mqtt.url,
      username: config.mqtt.username,
      password: mqttPassword ?? undefined,
      topicPrefix: config.mqtt.topicPrefix,
      discoveryPrefix: config.mqtt.discoveryPrefix,
      enabled: config.mqtt.enabled,
      alarms: config.mqtt.alarms,
      stateFile: path.join(config.stateDir, "mqtt-announced.json"),
      publicUrl: notifyUrl,
      ready,
    });
    console.log(`home assistant link ${config.mqtt.enabled ? "on" : "removing its entities"} (${config.mqtt.url.replace(/^mqtts?:\/\//, "")}, publish-only)`);
  }
  // Doorbell (doorbell.ts): a POST to the house while a person is at the front door; fire-and-forget, token never logged
  if (config.doorbell) {
    const token = credential("DOORBELL_TOKEN");
    const plan = doorbellPlan(config.doorbell, config.cameras, token);
    if (plan.on && token) {
      createDoorbell({ presence, camera: config.doorbell.camera, url: config.doorbell.url, token, repeatSeconds: config.doorbell.repeatSeconds, timeoutSeconds: config.doorbell.timeoutSeconds }).start();
      console.log(`doorbell on (${config.doorbell.camera} person → ${new URL(config.doorbell.url).host}, again every ${config.doorbell.repeatSeconds} s while there)`);
    } else if (!plan.on) console.log(`doorbell off (${plan.why})`);
  }
  console.log(`presence on (hold ${config.presence.holdSeconds} s, Claude wait ${config.presence.verifyTimeoutSeconds} s); /api/v1 ${apiKeys ? "on" : "off"}`);
}
// History: the last day every minute, the whole 13-day window at start and every 15 minutes (names, late verdicts)
void Promise.resolve(facesReady).then(() => syncHistory(13)); // after the first face matches, so names are in
setInterval(() => void syncHistory(1), 60_000).unref();
setInterval(() => void syncHistory(13), 15 * 60_000).unref();
console.log(key && config.ask.maxPerHour > 0 ? `ask on (${config.ask.model}, ${config.ask.days} days)` : "ask off");
const notifier =
  config.notify && push
    ? createNotifier({
        // the Live Activity starts once the alert went out (its picture comes with the alert), never holding it up
        channels: [live ? async (p) => { const n = await push.sendAlert(p); void live.onAlert(p).catch((e) => console.error(`live activity: ${e instanceof Error ? e.message : e}`)); return n; } : push.sendAlert],
        publicUrl: notifyUrl,
        cooldownSeconds: config.notify.cooldownSeconds,
        suppress: async (m) => !!(await feedback.check(m)),
        paused: pause ? (camera) => pause.alertsPaused(camera) : undefined,
        zoneNames: () => zones.names(),
        cameraOf: (id) => config.cameras.find((c) => c.id === id),
        enrich: [
          ...(faceService && source.tracksOf ? [namesEnricher({ faces: faceService, tracksOf: (m) => source.tracksOf!(m), config: config.faceAlerts })] : []),
          ...(unusual ? [unusual.enrich] : []),
        ],
      })
    : null;
console.log(notifier ? `notifications on for ${config.cameras.filter((c) => c.notify).map((c) => c.id).join(", ") || "no camera"}` : "notifications off");
const describing = config.cameras.filter((c) => c.describe).map((c) => c.id);
if (key) {
  const client = new Anthropic({ apiKey: key, maxRetries: 2, timeout: 15_000 });
  // claudeOn gates every picture check (verifier, delivery judge, the watches' matcher): with maxPerHour 0 none is built
  const used = modelsInUse(claudeOn ? config.cameras.filter(claudeMaySee) : [], config.claude, config.ask.maxPerHour > 0 ? config.ask.model : undefined);
  // tried again (backing off to 30 min) until Anthropic answers for each name: a lookup failure is never "unknown"
  void checkModelsUntilAnswered(used, (model) => client.models.retrieve(model)).catch(() => {});
}
for (const id of strayOverrides(config.cameras, config.claude)) {
  console.error(`[claude] claude.cameras names "${id}", which is no camera: ignored`);
}
if (key && describing.length && config.claude.maxPerHour > 0) {
  createVerifier({
    cameras: config.cameras,
    source,
    describer: perCamera(config.claude, (model) => claudeDescriber(key, model, config.claude.thinking, solKey)),
    waitSeconds: config.claude.waitSeconds,
    store: verdicts,
    maxPerHour: config.claude.maxPerHour,
    onVerdict: notifier ? notifier.onVerdict : undefined,
  }).start(solKey ? 500 : 1_000);
  if (solKey === null) console.error("[vision] Sol credential missing, using Claude");
  const models = modelsLine(config.cameras.filter((c) => c.describe), config.claude);
  const route = !solKey ? models : typeof solKey === "string" ? `${SOL}, fallback ${models}` : `${models}, fallback ${SOL}`;
  console.log(`verifier on for ${route} (max ${config.claude.maxPerHour}/h)`);
  const deliveryCams = config.cameras.filter((c) => c.deliveries && c.describe && c.record);
  if (deliveryCams.length) {
    createDeliveryChecker({
      cameras: config.cameras,
      source,
      verdicts,
      store: deliveries,
      judge: perCamera(config.claude, (model) => claudeDeliveryJudge(key, model, solKey)),
      frameAt: (cam, t) => recordingFrame(path.join(config.recordingsDir, cam.id), t, cam.id),
      // package pictures never wait in front of a clip or a delivery check: only when nothing else is cutting
      stayFrameAt: (cam, t) => frameWhenIdle(path.join(config.recordingsDir, cam.id), t),
      maxPerHour: 30,
      onDelivery: notifier
        ? (m, cam, d) => notifier.onDelivery(m, cam, d)
        : undefined,
      packages,
      // "Package still there" in the evening: off unless notify.packageReminder is set (one Claude call per package)
      reminder: notifier && config.notify?.packageReminder
        ? { at: config.notify.packageReminder, timeZone: config.ask.timeZone, onReminder: (m, cam, pkgs) => notifier.onPackageReminder(m, cam, pkgs, config.ask.timeZone) }
        : undefined,
    }).start();
    const pictures = deliveryCams.filter((c) => c.packageFrames).map((c) => `${c.id} until ${c.packageFrames!.until}`);
    console.log(`delivery check on for ${deliveryCams.map((c) => c.id).join(", ")}; package reminder ${notifier && config.notify?.packageReminder ? `at ${config.notify.packageReminder}` : "off"}; package pictures ${pictures.length ? pictures.join(", ") : "off"}`);
  }
} else {
  console.log("verifier off (no API key, no camera with describe: true, or maxPerHour 0)");
}

// Smoke and CO alarms: to everyone who sees the camera, whatever their rules or quiet hours (alarms.ts).
const soundCams = config.cameras.filter((c) => c.sound);
if (push && config.notify && soundCams.length) {
  createAlarmAlerts({
    cameras: config.cameras, source, send: push.sendUrgent, publicUrl: notifyUrl,
    file: path.join(config.stateDir, "alarms-sent.json"),
  }).start();
  console.log(`alarm alerts on for ${soundCams.map((c) => c.id).join(", ")}`);
}

// Alerts on cameras Claude doesn't check (no key, Claude off for the camera, indoor): straight from the detector.
const claudeChecks = !!key && config.claude.maxPerHour > 0;
const localCams = config.cameras.filter((c) => c.notify && !(claudeChecks && c.describe));
if (notifier && localCams.length) {
  createLocalAlerts({ cameras: localCams, source, onAlert: notifier.onDetection }).start();
  console.log(`detector alerts (not checked by Claude) for ${localCams.map((c) => c.id).join(", ")}`);
}
// Glass breaking and barks on cameras Claude checks: heard, not seen, so Claude never checks them (verifier.ts); they
// push straight from the sound service, like the cameras above (camera sounds + notify.labels).
const heardCams = config.cameras.filter((c) => c.notify && c.sounds && claudeChecks && c.describe);
if (notifier && heardCams.length) {
  createLocalAlerts({ cameras: heardCams, source, onAlert: notifier.onDetection, only: (l) => HEARD_LABELS.has(l) && !ALARM_LABELS.has(l) }).start();
  console.log(`sound alerts (glass, barks) for ${heardCams.map((c) => c.id).join(", ")}`);
}

if (notifier && loiter.cameras.length) {
  loiter.start(notifier.send);
  console.log(`loiter alerts on for ${loiter.cameras.join(", ")}`);
}

const server = app.listen(config.port, () => {
  if (!auth) console.warn("WARNING: no auth in the config: the app and live view are open to anyone who can reach it");
  console.log(`porchlight listening on :${config.port} (${config.cameras.length} cameras)`);
});
// WebSocket upgrades for live view (go2rtc MSE/WebRTC signalling): session and stream checked in upgrade.ts.
const trustedProxy = app.get("trust proxy fn") as (addr: string, i: number) => boolean;
server.on(
  "upgrade",
  createUpgradeHandler({
    session: auth ? (req) => auth.session(readCookie(req.headers.cookie)) : null,
    canWatch,
    originOk,
    go2rtcUrl: config.go2rtcUrl,
    // the live socket carries MSE, WebRTC and HLS (Safari away from home gets its playlist over it): one line per viewing
    onWatch: (req, user, src) => audit({ kind: "watch_live", user: user ? { id: user.id, name: user.name } : null, ip: upgradeAddress(req, trustedProxy, !!config.auth?.cloudflare), camera: cameraOf(src), detail: "live" }),
  }),
);
