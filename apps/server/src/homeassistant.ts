import { chmodSync } from "node:fs";
import type { CameraConfig } from "./config.js";
import { loadJson, saveJson } from "./jsonfile.js";
import { createMqtt, type MqttClient, type MqttOptions } from "./mqttwire.js";
import { ALARM_KINDS, HEALTH_VALUES, PRESENCE_KINDS, type AlarmKind, type CameraState, type KindState, type Presence, type PresenceEvent, type StateKind } from "./presence.js";

// Home Assistant over MQTT discovery (docs/api-design.md §5). Per camera with detection:
//   binary_sensor.<p>_<camera>_person | _vehicle | _animal   occupancy: present / clear (presence.ts, Claude-gated)
//   binary_sensor.<p>_<camera>_activity                       motion: anything there now (same gate)
//   event.<p>_<camera>                                        "arrived" / "left", once per moment
//   sensor.<p>_<camera>_health                                ok, offline, covered, dark, blurry, moved, lost, unknown, paused
//   binary_sensor.<p>_<camera>_smoke | _co                    only with mqtt.alarms, on cameras with "sound": an extra
//                                                             signal; the urgent push (alarms.ts) stays the real path
// <p> = mqtt.topicPrefix ("porchlight"). States are retained; <p>/availability is the last will ("offline").
//
// The four guards from the HA link the owner removed on 2026-10-16 (§2), each enforced here or in a test:
// 1. Nothing turns on for an unverified detection: every state comes from presence.ts, which waits for Claude (5 s max)
//    and never counts a hushed one (presence.test.ts, homeassistant.test.ts "never publishes ON for a hushed moment").
// 2. No duplicate pushes: Porchlight sends nothing to HA's notify or webhooks; this only publishes states
//    (ha-guards.test.ts scans the server for any HA webhook or notify call).
// 3. Retained topics don't pile up: every topic written is remembered in <stateDir>/mqtt-announced.json; at each connect
//    the ones this config no longer has are cleared (empty retained payload), and `mqtt.enabled: false` clears them all
//    and stays off. Capped at MAX_TOPICS.
// 4. Loose coupling: publish-only (mqttwire.ts has no SUBSCRIBE), only our own topics (allowTopic), nothing waits on the
//    broker, and a dead broker only drops messages (counted).

export const MAX_TOPICS = 400;
const KIND_NAMES: Record<StateKind, string> = { person: "Person", vehicle: "Vehicle", animal: "Animal", activity: "Activity" };
const ALARM_NAMES: Record<AlarmKind, { name: string; device_class: string }> = {
  smoke: { name: "Smoke alarm", device_class: "smoke" },
  co: { name: "CO alarm", device_class: "carbon_monoxide" },
};

export interface HaOptions {
  presence: Pick<Presence, "state" | "subscribe">;
  cameras: CameraConfig[];
  url: string;
  username?: string;
  password?: string;
  topicPrefix: string;
  discoveryPrefix: string;
  /** false = remove everything this install announced, then stay off. */
  enabled: boolean;
  /** Smoke / CO entities on cameras with "sound" (mqtt.alarms, default off). */
  alarms?: boolean;
  /** Remembers every retained topic written (guard 3). null = memory only (tests). */
  stateFile: string | null;
  /** Links in the attributes and events go to the moment page here. */
  publicUrl?: string;
  /** Wait for this before connecting (the presence tracker's first pass: "online" only once its state is rebuilt). */
  ready?: Promise<unknown>;
  log?: (msg: string) => void;
  /** Tests: the MQTT client (default: mqttwire.ts over TCP). */
  mqtt?: (o: MqttOptions) => Pick<MqttClient, "publish" | "end" | "connected" | "status">;
}

interface Entity {
  configTopic: string;
  config: Record<string, unknown>;
  /** Retained topics this entity writes (cleared with it). */
  stateTopics: string[];
}

/** Every entity for these cameras, in a fixed order. */
export function entitiesFor(
  cameras: (Pick<CameraConfig, "id" | "name" | "indoor"> & { sound?: boolean })[],
  p: { topicPrefix: string; discoveryPrefix: string; alarms?: boolean },
): Entity[] {
  const P = p.topicPrefix;
  const availability = `${P}/availability`;
  const out: Entity[] = [];
  for (const c of cameras) {
    const device = { identifiers: [`${P}_${c.id}`], name: `Porchlight ${c.name}`, manufacturer: "Porchlight", model: c.indoor ? "Indoor camera" : "Outdoor camera" };
    const common = { availability_topic: availability, device, origin: { name: "Porchlight" } };
    for (const kind of [...PRESENCE_KINDS, "activity"] as StateKind[]) {
      const id = `${P}_${c.id}_${kind}`;
      const state = `${P}/${c.id}/${kind}`;
      out.push({
        configTopic: `${p.discoveryPrefix}/binary_sensor/${id}/config`,
        config: {
          name: KIND_NAMES[kind],
          unique_id: id,
          default_entity_id: `binary_sensor.${id}`, // HA 2026.4 dropped object_id
          device_class: kind === "activity" ? "motion" : "occupancy",
          state_topic: state,
          payload_on: "ON",
          payload_off: "OFF",
          json_attributes_topic: `${state}/attributes`,
          ...common,
        },
        stateTopics: [state, `${state}/attributes`],
      });
    }
    out.push({
      configTopic: `${p.discoveryPrefix}/event/${P}_${c.id}_event/config`,
      config: {
        name: "Arrivals",
        unique_id: `${P}_${c.id}_event`,
        default_entity_id: `event.${P}_${c.id}`,
        event_types: ["arrived", "left"],
        state_topic: `${P}/${c.id}/event`,
        ...common,
      },
      stateTopics: [], // events aren't retained
    });
    out.push({
      configTopic: `${p.discoveryPrefix}/sensor/${P}_${c.id}_health/config`,
      config: {
        name: "Health",
        unique_id: `${P}_${c.id}_health`,
        default_entity_id: `sensor.${P}_${c.id}_health`,
        device_class: "enum",
        options: [...HEALTH_VALUES],
        entity_category: "diagnostic",
        state_topic: `${P}/${c.id}/health`,
        ...common,
      },
      stateTopics: [`${P}/${c.id}/health`],
    });
    if (!p.alarms || !c.sound) continue;
    for (const kind of ALARM_KINDS) {
      const id = `${P}_${c.id}_${kind}`;
      const state = `${P}/${c.id}/${kind}`;
      out.push({
        configTopic: `${p.discoveryPrefix}/binary_sensor/${id}/config`,
        config: {
          ...ALARM_NAMES[kind],
          unique_id: id,
          default_entity_id: `binary_sensor.${id}`,
          state_topic: state,
          payload_on: "ON",
          payload_off: "OFF",
          json_attributes_topic: `${state}/attributes`,
          ...common,
        },
        stateTopics: [state, `${state}/attributes`],
      });
    }
  }
  return out;
}

/** The only topics this install may write: its own prefix, and discovery configs named with that prefix. */
export function topicGuard(p: { topicPrefix: string; discoveryPrefix: string }): (topic: string) => boolean {
  const own = new RegExp(`^${p.topicPrefix}/[a-z0-9_/]+$`);
  const disc = new RegExp(`^${p.discoveryPrefix}/(binary_sensor|sensor|event)/${p.topicPrefix}_[a-z0-9_]+/config$`);
  return (t) => own.test(t) || disc.test(t);
}

// mqtt.topicPrefix / discoveryPrefix as config.ts allows them
const ANY_PREFIX = "[a-z][a-z0-9_]{0,31}";
const PAST_OWN = new RegExp(`^${ANY_PREFIX}/(availability|[a-z0-9_]+/(person|vehicle|animal|activity|smoke|co)(/attributes)?|[a-z0-9_]+/health)$`);
const PAST_DISC = new RegExp(`^${ANY_PREFIX}/(binary_sensor|sensor|event)/${ANY_PREFIX}_[a-z0-9_]+_(person|vehicle|animal|activity|smoke|co|event|health)/config$`);
/** A retained topic this code could have written under any prefix: the only kind mqtt-announced.json may name for clearing
 *  after topicPrefix or discoveryPrefix changed (the current guard refuses the old names). */
export const pastTopic = (t: string) => PAST_OWN.test(t) || PAST_DISC.test(t);

export function createHomeAssistant(o: HaOptions) {
  const log = o.log ?? ((m: string) => console.log(`[homeassistant] ${m}`));
  const P = o.topicPrefix;
  const availability = `${P}/availability`;
  const base = (o.publicUrl ?? "").replace(/\/$/, "");
  const topicsOf = (cameras: CameraConfig[]) => [...entitiesFor(cameras, o).flatMap((e) => [e.configTopic, ...e.stateTopics]), availability];
  // Past MAX_TOPICS only the first cameras are linked: their entities, and nothing else published for the rest
  let linked = o.cameras;
  if (topicsOf(linked).length > MAX_TOPICS) {
    while (linked.length && topicsOf(linked).length > MAX_TOPICS) linked = linked.slice(0, -1);
    log(`${topicsOf(o.cameras).length} topics is more than ${MAX_TOPICS}: only ${linked.map((c) => c.id).join(", ") || "no cameras"} announced`);
  }
  const cams = new Map(linked.map((c) => [c.id, c]));
  const entities = entitiesFor(linked, o);
  const all = () => topicsOf(linked);
  const own = topicGuard(o);
  // What an earlier run wrote. Under another prefix those names fail `own`, yet they must still be cleared; anything
  // this code could never have written is left alone (and forgotten).
  const saved = o.stateFile ? loadJson<{ topics?: unknown }>(o.stateFile)?.topics : null;
  const remembered: unknown[] = Array.isArray(saved) ? saved : [];
  const announced = new Set<string>(remembered.filter((t): t is string => typeof t === "string" && (own(t) || pastTopic(t))));
  if (announced.size < remembered.length) log(`ignored ${remembered.length - announced.size} topics in ${o.stateFile} that Porchlight never writes`);
  const past = new Set([...announced].filter((t) => !own(t)));
  let mode: "on" | "removing" | "removed" = o.enabled ? "on" : "removing";
  let client: ReturnType<NonNullable<HaOptions["mqtt"]>> | null = null;
  let lastPublish: number | null = null;
  const alarmsOn = (camera: string) => !!o.alarms && !!cams.get(camera)?.sound;
  /** Our own topics, plus the earlier run's old-prefix ones, which only ever get an empty (clearing) payload. */
  const allow = (t: string) => own(t) || past.has(t);

  function remember(topics: Set<string>) {
    announced.clear();
    for (const t of topics) announced.add(t);
    if (!o.stateFile) return;
    try {
      saveJson(o.stateFile, { topics: [...topics].sort() });
      chmodSync(o.stateFile, 0o600);
    } catch (e) {
      log(`couldn't save ${o.stateFile}: ${e instanceof Error ? e.message : e}`);
    }
  }

  function pub(topic: string, payload: string, retain = true) {
    if (payload !== "" && !own(topic)) throw new Error(`refused to write to ${topic}: only cleared, not one of this config's topics`);
    if (client?.publish(topic, payload, { retain })) lastPublish = Date.now() / 1000;
  }

  const attrs = (s: KindState) => ({
    moment: s.moment,
    check: s.check,
    verified: s.check === "verified",
    since: s.since,
    last_seen: s.lastSeen,
    clear_at: s.clearAt,
    url: s.moment && base ? `${base}/moments/${encodeURIComponent(s.moment)}` : null,
  });

  function publishKind(camera: string, kind: StateKind | AlarmKind, s: KindState) {
    if (!cams.has(camera)) return;
    pub(`${P}/${camera}/${kind}`, s.on ? "ON" : "OFF");
    pub(`${P}/${camera}/${kind}/attributes`, JSON.stringify(attrs(s)));
  }

  function publishCamera(s: CameraState) {
    if (!cams.has(s.camera)) return; // left out by mqtt.cameras or MAX_TOPICS: never written, so never left behind
    for (const kind of [...PRESENCE_KINDS, "activity"] as StateKind[]) publishKind(s.camera, kind, s[kind]);
    pub(`${P}/${s.camera}/health`, s.health);
    if (alarmsOn(s.camera)) for (const kind of ALARM_KINDS) if (s[kind]) publishKind(s.camera, kind, s[kind]);
  }

  /** At every (re)connect: clear what's gone, announce, say online, then every state (retained, so HA has them all). */
  function sync() {
    if (mode !== "on") return remove();
    const now = new Set(all());
    const gone = [...announced].filter((t) => !now.has(t));
    for (const t of gone) pub(t, "");
    if (gone.length) log(`cleared ${gone.length} retained topics this config no longer has`);
    for (const e of entities) pub(e.configTopic, JSON.stringify(e.config));
    pub(availability, "online");
    for (const s of o.presence.state()) publishCamera(s);
    remember(now);
    log(`${entities.length} entities announced for ${[...cams.keys()].join(", ")}`);
  }

  /** mqtt.enabled false: clear every topic this install ever wrote (and what this config would write), then stay off. */
  function remove() {
    const topics = new Set([...announced, ...all()]);
    for (const t of topics) pub(t, "");
    remember(new Set());
    mode = "removed";
    log(`removed: cleared ${topics.size} retained topics; Home Assistant drops the entities`);
    void client?.end();
  }

  function onEvent(e: PresenceEvent) {
    if (mode !== "on" || !client?.connected || !cams.has(e.camera)) return;
    if (e.type === "presence") publishKind(e.camera, e.kind, e.state);
    else if (e.type === "health") pub(`${P}/${e.camera}/health`, e.health);
    else if (e.type === "alarm") {
      if (alarmsOn(e.camera)) publishKind(e.camera, e.kind, e.state);
    } else if (e.type === "moment")
      pub(
        `${P}/${e.camera}/event`,
        JSON.stringify({ event_type: e.event, moment: e.moment, label: e.label, check: e.check, verified: e.check === "verified", url: base ? `${base}/moments/${encodeURIComponent(e.moment)}` : null }),
        false,
      );
  }

  const unsubscribe = o.presence.subscribe(onEvent);
  let stopped = false;
  void Promise.resolve(o.ready).then(() => {
    if (stopped) return;
    client = (o.mqtt ?? createMqtt)({
      url: o.url,
      username: o.username,
      password: o.password,
      clientId: `${P}-${process.pid}`,
      will: { topic: availability, payload: "offline", retain: true },
      allowTopic: allow,
      onConnect: sync,
      log: (m) => log(m),
    });
  });

  return {
    status: () => ({
      mode,
      ...(client?.status() ?? { broker: o.url.replace(/^mqtts?:\/\//, ""), secure: o.url.startsWith("mqtts:"), connected: false, lastError: null }),
      entities: mode === "on" ? entities.length : 0,
      cameras: [...cams.keys()],
      lastPublish,
      entityIds: mode === "on" ? entities.map((e) => String(e.config.default_entity_id)) : [],
    }),
    async stop() {
      stopped = true;
      unsubscribe();
      await client?.end();
    },
  };
}

export type HomeAssistant = ReturnType<typeof createHomeAssistant>;
