import { readFileSync } from "node:fs";
import { z } from "zod";

/** Sounds the microphone can listen for besides smoke / CO (services/sound, YAMNet): a camera's `sounds`. */
export const HEARD_SOUNDS = ["glass_break", "dog_bark"] as const;

const Camera = z.object({
  id: z.string().regex(/^[a-z0-9_]+$/),
  name: z.string().min(1),
  live: z.object({
    // go2rtc stream names: small one for grid tiles, bigger one for the camera page
    tile: z.string(),
    full: z.string(),
  }),
  indoor: z.boolean().default(false),
  // Second-stage check + description by Claude (outdoor cameras only by default: indoor frames stay in the house)
  describe: z.boolean().default(false),
  // What the camera covers, for the describer's prompt ("the front porch looking out to the street")
  note: z.string().optional(),
  // A camera's Claude model goes in the top-level claude.cameras, never here (a camera object change restarts the
  // detector): refused rather than silently ignored
  claude: z.never({ error: "a camera's Claude model goes in the top-level claude.cameras, by camera id" }).optional(),
  // Continuous recording (deploy/recorder): which go2rtc stream to copy and how many days to keep
  // eventsOnly: keep only segments around detector activity (indoor panels; recorder upkeep prunes the rest)
  record: z
    .object({ stream: z.string().regex(/^[A-Za-z0-9_]+$/), days: z.number().positive().max(60), eventsOnly: z.boolean().default(false) })
    .optional(),
  // Which labels make a moment an alert (and, if the camera has alert zones, only inside them)
  alerts: z.object({ labels: z.array(z.string()).default(["person"]) }).prefault({}),
  // Labels that only count inside one of the camera's zones (street traffic past the porch): ignored elsewhere
  onlyInZones: z.array(z.string()).default([]),
  // Delivery check (deliveries.ts): before/after frames of each real visit, Claude says if a package was left/taken.
  // Needs describe + record.
  deliveries: z.boolean().default(false),
  // Package pictures for a package detector later (docs/parcels-plan.md, section 7): while a package the delivery check
  // saw left is still open (packages.ts), keep a frame from the recording every `everyMinutes`, for at most `hours`
  // after it was left, for packages left before `until` (a UTC date: collecting stops by itself). Shadow only: these
  // frames never go to Claude and nothing is pushed. Needs deliveries. Absent = off.
  packageFrames: z
    .object({
      everyMinutes: z.number().int().min(5).max(240).default(30),
      hours: z.number().min(1).max(48).default(24),
      // midnight UTC of this date; a date that doesn't exist (2027-02-30) is refused, never read as "off"
      until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => {
        const t = Date.parse(`${d}T00:00:00Z`);
        return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d;
      }, {
        message: "until must be a real date (YYYY-MM-DD, UTC)",
      }),
    })
    .optional(),
  // Face recognition (services/search/faces.py): who each person is, from faces an admin named. Needs record (faces
  // come from the full-resolution recording). Runs in the house, so indoor cameras can use it too.
  faces: z.boolean().default(false),
  // Camera moved / covered check (services/aim) on cameras with detection. Off for one that's moved on purpose (the
  // music-room panel sits loose on a desk, 2026-10-19).
  aim: z.boolean().optional(), // absent = on
  // Listen for smoke and CO alarms on this camera's microphone (services/sound). Runs in the house; audio is never kept.
  sound: z.boolean().default(false),
  // Glass breaking and dog barking on this camera's microphone (services/sound, YAMNet). Absent = off. Runs in the
  // house; audio is never kept. `thresholds`: YAMNet score a window needs; `minDbfs`: how loud it must be (defaults
  // from the porch replay, docs/sound-classes.md: glass 0.5 and -25 dBFS, barks 0.5 and -50). Glass is always an
  // alert; a bark only when dog_bark is in `alerts.labels` or `notify.labels`. Either pushes only when it's in
  // `notify.labels`, then by each person's rules for the camera.
  sounds: z
    .object({
      labels: z.array(z.enum(HEARD_SOUNDS)).min(1),
      thresholds: z.partialRecord(z.enum(HEARD_SOUNDS), z.number().min(0.05).max(0.99)).optional(),
      minDbfs: z.partialRecord(z.enum(HEARD_SOUNDS), z.number().min(-70).max(0)).optional(),
    })
    .optional(),
  // Sign-in names: while every one of them is home (their phone's presence link), the camera isn't watched or kept
  // (pause.ts). A music room, 2026-10-22. Unknown presence never pauses.
  pauseWhenHome: z.array(z.string().regex(/^[a-z0-9_-]+$/)).default([]),
  // Loitering (loiter.ts): one of these labels in view for `seconds` or more is its own push, once per moment. Absent =
  // off. Person by default: a parked car or a poster goes still and quiet in the detector, but a pet is just a pet.
  loiter: z.object({ seconds: z.number().int().min(30).max(3600), labels: z.array(z.string()).min(1).default(["person"]) }).optional(),
  // The indoor rule (pause.ts): "all" = paused while every listed person is home (absent = all), "any" = while one is
  pauseMode: z.enum(["all", "any"]).optional(),
  // What a pause stops: "watch" = detection and keeping footage (absent = watch), "alerts" = only the pushes (never
  // smoke / CO). Optional, not defaulted: a camera without them stays byte-for-byte the same in the merged config.
  pauseWhat: z.enum(["watch", "alerts"]).optional(),
  // Phone notifications for this camera (gated by Claude's verdict): which checked labels notify
  notify: z.object({ labels: z.array(z.string()).min(1) }).optional(),
  // Porchlight's own detector (services/detect): stream to analyse, labels, rate; read by the Python service
  detect: z
    .object({
      stream: z.string().regex(/^[A-Za-z0-9_]+$/),
      labels: z.array(z.string()).optional(),
      maxFps: z.number().positive().max(10).optional(),
      width: z.number().int().min(160).max(1920).optional(),
      thresholds: z.record(z.string(), z.number().min(0).max(1)).optional(),
    })
    .optional(),
}).refine((c) => !(c.indoor && (c.describe || c.deliveries)), {
  // Rule 7: indoor frames never leave the house. The app's camera page strips these; a hand edit of the file must fail too.
  message: "an indoor camera can't have describe or deliveries: its frames never go to Claude (rule 7)",
}).refine((c) => !c.packageFrames || c.deliveries, {
  message: "packageFrames needs deliveries: it keeps pictures of the packages the delivery check saw left",
});

/** Models that take thinking {type: "disabled"} (Haiku 5.5 at effort high or below; the describer runs at low). */
export const thinkingCanBeOff = (model: string) => /^claude-haiku-/.test(model);
/** Rule 7 again at each Claude call site, in case a camera list ever skips the schema. */
export const claudeMaySee = (c: { indoor?: boolean; describe?: boolean }) => !!c.describe && !c.indoor;

const Config = z.object({
  port: z.number().int().default(8090),
  go2rtcUrl: z.string().url().default("http://127.0.0.1:1984"),
  webDir: z.string().default("/opt/porchlight/apps/web/dist"),
  cameras: z.array(Camera).default([]), // a new install starts empty and adds cameras in the app
  // Writable state (verdicts.json); systemd StateDirectory on the reference install
  stateDir: z.string().default("/var/lib/porchlight"),
  recordingsDir: z.string().default("/media/porchlight/recordings"),
  detectDir: z.string().default("/var/lib/porchlight-detect"),
  // Smoke / CO alarm events from services/sound (cameras with "sound": true), same format as the detector's
  soundDir: z.string().default("/var/lib/porchlight-sound"),
  // Glass breaking / barks from services/sound/porchlight_heard.py (cameras with "sounds"), its own unit and folder
  heardDir: z.string().default("/var/lib/porchlight-heard"),
  // Camera moved / covered state from services/aim
  aimDir: z.string().default("/var/lib/porchlight-aim"),
  momentGapSeconds: z.number().min(5).max(600).default(30),
  // Phone alerts by Web Push: the HTTPS address the links in them point to
  notify: z
    .object({
      // Absent: auth.publicUrl, else links relative to the address the phone subscribed on (a Docker install's starter
      // leaves it out rather than pointing every alert at a placeholder). The iPhone app's pictures need it set.
      publicUrl: z.string().url().optional(),
      cooldownSeconds: z.number().min(0).default(30),
      // "Package still there" push at this house time (HH:MM, ask.timeZone) for packages left that day and not seen
      // taken, after one Claude check each (packages.ts). Absent = off.
      packageReminder: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
      // Alerts to the iPhone app (apns.ts). The .p8 key is the credential APNS_KEY (systemd: the file KEY in the
      // credentials folder apns); without it app alerts stay off. `critical`: smoke / CO as Critical Alerts, only once
      // Apple has granted the app that entitlement (docs/ios-app.md).
      apns: z
        .object({
          keyId: z.string().regex(/^[A-Z0-9]{10}$/),
          teamId: z.string().regex(/^[A-Z0-9]{10}$/),
          topic: z.string().regex(/^[A-Za-z0-9.-]{1,200}$/), // the app's bundle id
          critical: z.boolean().default(false),
        })
        .optional(),
      // "Someone is at the door" as a Live Activity on the app (liveactivity.ts): only these cameras (absent = off),
      // only for people who turned it on for their iPhone; ended when the moment ends or after `minutes`.
      liveActivity: z
        .object({
          cameras: z.array(z.string()).min(1),
          minutes: z.number().int().min(1).max(480).default(10), // iOS ends any Live Activity after 8 h
        })
        .optional(),
    })
    .optional(),
  // Off-site copies of alert clips (offsite.ts) to an S3 bucket. Outdoor recorded cameras only; the key comes from the
  // OFFSITE_KEY_ID / OFFSITE_KEY credentials and should be able to write but not delete. After keepDays the app hides
  // each copy (a B2 hide; the bucket's lifecycle rule purges hidden files).
  offsite: z
    .object({
      // Leave endpoint, region and bucket out for a B2 key restricted to one bucket: they come from the key (b2Authorize)
      endpoint: z.string().url().optional(),
      region: z.string().optional(), // default: from a B2 endpoint (s3.<region>.backblazeb2.com)
      bucket: z.string().min(3).optional(),
      prefix: z.string().regex(/^([A-Za-z0-9._-]+\/)*$/).default("porchlight/"),
      keepDays: z.number().int().positive().default(30),
      cameras: z.array(z.string()).optional(),
      // Which moments are copied (docs/features-2026-12.md). Alerts as before; people = any moment with a person seen,
      // not only alerts; starred = moments someone starred (stars.ts). Hushed ones count too (rule 6), indoor never (7).
      important: z
        .object({ alerts: z.boolean().default(true), people: z.boolean().default(false), starred: z.boolean().default(false) })
        .default({ alerts: true, people: false, starred: false }),
      // How long a starred moment's copy is kept (default: keepDays). Unstarring brings it back to keepDays.
      starredKeepDays: z.number().int().positive().max(365).optional(), // stars.ts keeps a star 400 days
    })
    .optional(),
  visionPrimary: z.enum(["claude", "claude-with-sol", "sol"]).default("claude"),
  claude: z
    .object({
      model: z.string().default("claude-haiku-5-5"),
      maxPerHour: z.number().int().min(0).default(120),
      // Seconds after a moment's first sighting before Claude is asked. The detector's close-up is written once, when
      // the track is confirmed (~1 s), so waiting longer only changes which track is the key: 3 % of porch moments over
      // 30 days (2026-11-24 replay). A hushed key that another track takes over is checked again (verifier.ts).
      waitSeconds: z.number().min(0).max(30).default(0),
      // "disabled" skips Haiku's adaptive thinking (faster). Verdict quality unmeasured: evaluate before switching.
      // Haiku only: Sonnet 5.5 and Opus 5.5 answer a 400 to it, which would fail every check (refused below).
      thinking: z.enum(["adaptive", "disabled"]).default("adaptive"),
      // A camera's own model for its picture checks (verifier, delivery judge, alerts in your words), by camera id;
      // absent = model. Kept here, not in the camera object, so changing it never restarts the detector, sound,
      // heard or aim services (they fingerprint camera objects). claudemodel.ts
      cameras: z.record(z.string(), z.string().min(1)).default({}),
    })
    .prefault({})
    .refine((c) => c.thinking !== "disabled" || [c.model, ...Object.values(c.cameras)].every(thinkingCanBeOff), {
      message: 'claude.thinking "disabled" works only on Haiku models (Sonnet 5.5 and Opus 5.5 refuse it with a 400, which fails every check): use "adaptive", or Haiku for claude.model and every claude.cameras entry',
    }),
  // Sign-in (auth.ts). Without it the app is open (dev and tests only; the server logs a warning).
  auth: z
    .object({
      rpId: z.string(), // passkeys belong to this host name
      origins: z.array(z.string().url()).min(1), // HTTPS origins where passkeys work
      publicUrl: z.string().url().optional(), // invite links; absent = the address the admin's browser is on
      // The reverse proxy's address: its X-Forwarded-Proto/For are believed. Express's words (loopback, uniquelocal...)
      // plus `gateway` / `network` for a proxy on the Docker host / on the compose network (homenet.ts proxyTrust).
      trustProxy: z.string().default("loopback"),
      // Which private client addresses are the house's network (sign-in ceiling waived, "at home", /metrics, LAN-only
      // API keys): addresses, CIDRs, loopback / linklocal / uniquelocal. Unset: every private address, but none in a
      // container (Docker's forwarders hide who a visitor is; homenet.ts lanAddresses).
      lan: z.string().optional(),
      // Cloudflare in front of that proxy: its CF-Connecting-IP names the visitor, believed only from Cloudflare's own
      // addresses (homenet.ts). Off: the header is ignored (any other proxy passes a visitor's own copy through).
      cloudflare: z.boolean().default(false),
      cookie: z.string().regex(/^[A-Za-z0-9_]{1,40}$/).default("porchlight_session"), // session cookie name
      // Other family apps that sign people in with these accounts (auth.ts, "peers"). Each one's secret token is the
      // credential PEER_<NAME> (filled in at start, never written in this file); a peer without one is off.
      peers: z
        .array(
          z.object({
            name: z.string().regex(/^[a-z0-9-]{1,32}$/),
            origins: z.array(z.string().url()).min(1),
            token: z.string().optional(),
            // The peer's own iPhone apps ("<TEAMID>.<bundle id>", the photo app's since 2026-11-18): listed in
            // /.well-known/apple-app-site-association so iOS lets them use these passkeys (auth.ts appIds, peerOrigins).
            apps: z.array(z.string().regex(/^[A-Z0-9]{10}\.[A-Za-z0-9.-]{1,200}$/)).optional(),
          }),
        )
        .default([]),
      // This install's own iPhone apps ("<TEAMID>.<bundle id>", apps/ios): listed in apple-app-site-association with
      // the peers' so the app may use these passkeys (its sign-ins report https://<rpId> as their origin).
      apps: z.array(z.string().regex(/^[A-Z0-9]{10}\.[A-Za-z0-9.-]{1,200}$/)).default([]),
    })
    .optional(),
  // Share a clip (shares.ts): admins make expiring links to one moment's clip or snapshot. Off by default.
  shares: z.object({ enabled: z.boolean().default(false) }).optional(),
  // Audit log (audit.ts): who signed in, watched, changed settings or shared a clip. On by default; it only records.
  // One file per UTC day in <stateDir>/audit, kept `days` days; past maxMBPerDay a day's further events are counted.
  audit: z
    .object({ enabled: z.boolean().default(true), days: z.number().int().min(1).max(400).default(90), maxMBPerDay: z.number().min(0.1).max(100).default(4) })
    .prefault({}),
  // Unusual for this time (unusual.ts): flags alerts whose label is rare on that camera at that time of day, and lets
  // each person take only those (Settings → Notifications). Absent = off: no flag, no change to any push.
  unusual: z
    .object({
      windowDays: z.number().int().min(14).max(120).default(42),
      minHistoryDays: z.number().int().min(7).max(60).default(14),
      minScore: z.number().min(0.5).max(1).default(0.75), // 0.75 = seen at this time on at most 1 in 16 of its days
      cameras: z.array(z.string()).optional(), // default: every camera
    })
    .refine((u) => u.minHistoryDays <= u.windowDays, { message: "unusual.minHistoryDays can't be more than windowDays" })
    .optional(),
  // Who is at each camera right now (presence.ts, docs/api-design.md): person / vehicle / animal present or clear, gated
  // by Claude's verdict where Claude checks. Feeds Home Assistant (mqtt), /api/v1 and the doorbell; runs only when one of them is on.
  // holdSeconds: "clear" waits this long after the last track ends (the detector writes the end 6 s after the last
  // sighting); verifyTimeoutSeconds: no verdict that long after a track counts = present anyway, marked not verified.
  presence: z
    .object({ holdSeconds: z.number().min(0).max(600).default(30), verifyTimeoutSeconds: z.number().min(1).max(60).default(5) })
    .prefault({}),
  // Home Assistant over MQTT with discovery (homeassistant.ts). Absent = off. Publish-only: Porchlight never subscribes
  // and takes no commands. The password is the credential MQTT_PASSWORD (systemd: the file PASSWORD in the folder
  // credentials/mqtt). enabled: false = connect once, remove every entity this install announced, and stay off.
  mqtt: z
    .object({
      enabled: z.boolean().default(true),
      url: z.string().regex(/^mqtts?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/, "mqtt.url is mqtt://host[:port] or mqtts://host[:port]"),
      username: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).default("porchlight"),
      topicPrefix: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/).default("porchlight"),
      discoveryPrefix: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/).default("homeassistant"),
      cameras: z.array(z.string()).optional(), // default: every camera with detection
      // Smoke / CO as binary sensors on cameras with "sound" (an extra signal: Porchlight's urgent push stays the real
      // path). Off until set; turning it off again clears those entities at the next connect.
      alarms: z.boolean().default(false),
    })
    .optional(),
  // Doorbell (doorbell.ts): while a person is at `camera` (presence.ts: Claude-gated, like Home Assistant's), POST `url`
  // with the bearer token from the credential DOORBELL_TOKEN (systemd: the file TOKEN in the folder credentials/doorbell),
  // at once on arrival and every repeatSeconds (5) while they're there. Fire-and-forget, timeoutSeconds each. Absent = off.
  doorbell: z
    .object({
      url: z
        .string()
        .url()
        .refine((u) => /^https?:$/.test(new URL(u).protocol) && !new URL(u).username && !new URL(u).password, "doorbell.url is http(s)://host[:port]/path, no login in it"),
      camera: z.string().regex(/^[A-Za-z0-9_-]+$/),
      // above the receiver's cooldown, below its hold (the reference receiver: cooldown 3 s, hold 10 s)
      repeatSeconds: z.number().min(2).max(300).default(5),
      timeoutSeconds: z.number().min(1).max(30).default(5),
    })
    .optional(),
  // The documented API, /api/v1 (apiv1.ts, apikeys.ts): admins make keys in Settings → API and Home Assistant. Absent =
  // off (every /api/v1 path then answers like any other unknown /api path).
  // askPerHour: Ask questions through keys with the `ask` scope, all keys together, each hour (each one is a Claude
  // call; the app's own Ask has its own ask.maxPerHour). 0 = no Ask through the API.
  api: z.object({ enabled: z.boolean().default(false), askPerHour: z.number().int().min(0).max(60).default(6) }).optional(),
  // Security headers (headers.ts): "report-only" logs what the content policy would block instead of blocking it
  csp: z.enum(["enforce", "report-only"]).default("enforce"),
  // Camera health (health.ts): push admins when a camera goes offline or blurry (moved / covered / lost pushes are aim's)
  health: z.object({ alerts: z.boolean().default(false) }).prefault({}),
  // Visual search (services/search): CLIP over the detector's close-ups, on the reference install
  search: z.object({ url: z.string().url().default("http://127.0.0.1:8092") }).optional(),
  // Familiar faces in alerts (familiar.ts), on cameras with faces: `names` puts confident names in the push text (off
  // by default). A name counts only `scoreOver` above the face model's own bar and `margin` ahead of the next person.
  faceAlerts: z
    .object({ names: z.boolean().default(false), scoreOver: z.number().min(0).max(0.5).default(0.05), margin: z.number().min(0.05).max(1).default(0.1) })
    .prefault({}),
  // Ask: questions over the moment log (text only, no images)
  ask: z
    .object({
      model: z.string().default("claude-haiku-5-5"),
      days: z.number().positive().max(30).default(7),
      maxLines: z.number().int().min(10).max(3000).default(1500),
      maxPerHour: z.number().int().min(0).default(30),
      // The house's time zone (Ask, quiet hours). Default: the server's own, which is often UTC in a container: set it.
      timeZone: z.string().default(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"),
    })
    .prefault({}),
});

export type CameraConfig = z.infer<typeof Camera>;
/** One camera's schema (tests parse a camera alone). */
export const CameraSchema = Camera;
export type Config = z.infer<typeof Config>;

export function loadConfig(path = process.env.PORCHLIGHT_CONFIG ?? "/etc/porchlight/porchlight.json"): Config {
  return Config.parse(JSON.parse(readFileSync(path, "utf8")));
}

/** Validate a config object (apply-cli.ts checks the merged config before writing it). */
export function parseConfig(raw: unknown): Config {
  return Config.parse(raw);
}
