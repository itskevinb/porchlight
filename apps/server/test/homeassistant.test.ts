import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CameraConfig } from "../src/config.js";
import { createHomeAssistant, entitiesFor, MAX_TOPICS, pastTopic, topicGuard } from "../src/homeassistant.js";
import type { MqttOptions } from "../src/mqttwire.js";
import { createPresence, type CameraState, type KindState, type PresenceEvent } from "../src/presence.js";
import { ZoneStore } from "../src/zones.js";
import { camera } from "./fixtures.js";

const off: KindState = { on: false, since: null, moment: null, check: null, lastSeen: null, clearAt: null };
const cams = [camera("front_porch", "Front porch"), camera("kitchen", "Kitchen", { indoor: true })] as CameraConfig[];
const row = (id: string, over: Partial<CameraState> = {}): CameraState => ({ camera: id, name: id, indoor: false, person: off, vehicle: off, animal: off, activity: off, health: "ok", ...over });

function setup(o: { enabled?: boolean; cameras?: CameraConfig[]; file?: string | null; states?: CameraState[]; alarms?: boolean } = {}) {
  const sent: { topic: string; payload: string; retain: boolean }[] = [];
  let opts: MqttOptions | null = null;
  let connected = false;
  let ended = false;
  const listeners: ((e: PresenceEvent) => void)[] = [];
  const states: CameraState[] = o.states ?? [row("front_porch"), row("kitchen", { indoor: true })];
  const ha = createHomeAssistant({
    presence: { state: () => states, subscribe: (fn) => (listeners.push(fn), () => {}) },
    cameras: o.cameras ?? cams,
    url: "mqtt://broker.invalid:1883",
    username: "porchlight",
    password: "pw",
    topicPrefix: "porchlight",
    discoveryPrefix: "homeassistant",
    enabled: o.enabled ?? true,
    alarms: o.alarms,
    stateFile: o.file ?? null,
    publicUrl: "https://porch.example",
    log: () => {},
    mqtt: (mo) => {
      opts = mo;
      return {
        publish: (topic, payload, { retain }) => {
          if (!mo.allowTopic(topic)) throw new Error(`refused ${topic}`);
          if (!connected) return false;
          sent.push({ topic, payload, retain });
          return true;
        },
        end: async () => void (ended = true),
        get connected() {
          return connected;
        },
        status: () => ({ broker: "broker.invalid:1883", secure: false, connected, lastError: null }),
      };
    },
  });
  const connect = async () => {
    await new Promise((r) => setTimeout(r, 0)); // the client is made once presence is ready
    connected = true;
    opts!.onConnect!();
  };
  const emit = (e: PresenceEvent) => listeners.forEach((fn) => fn(e));
  return { ha, sent, connect, emit, states, opts: () => opts!, ended: () => ended };
}

describe("Home Assistant discovery", () => {
  it("announces per camera: person / vehicle / animal / activity, arrivals, health; default_entity_id, never object_id", () => {
    const e = entitiesFor([cams[0]], { topicPrefix: "porchlight", discoveryPrefix: "homeassistant" });
    expect(e.map((x) => x.config.default_entity_id)).toEqual([
      "binary_sensor.porchlight_front_porch_person",
      "binary_sensor.porchlight_front_porch_vehicle",
      "binary_sensor.porchlight_front_porch_animal",
      "binary_sensor.porchlight_front_porch_activity",
      "event.porchlight_front_porch",
      "sensor.porchlight_front_porch_health",
    ]);
    for (const x of e) {
      expect(x.config).not.toHaveProperty("object_id");
      expect(x.config.availability_topic).toBe("porchlight/availability");
    }
    expect(e[0].config).toMatchObject({ device_class: "occupancy", state_topic: "porchlight/front_porch/person", json_attributes_topic: "porchlight/front_porch/person/attributes" });
    expect(e[4].config.event_types).toEqual(["arrived", "left"]);
  });

  it("on connect: configs, then online, then every state retained; the will is a retained offline", async () => {
    const s = setup();
    await s.connect();
    expect(s.opts().will).toEqual({ topic: "porchlight/availability", payload: "offline", retain: true });
    const topics = s.sent.map((x) => x.topic);
    const online = topics.indexOf("porchlight/availability");
    expect(topics.slice(0, online).every((t) => t.endsWith("/config"))).toBe(true);
    expect(s.sent[online].payload).toBe("online");
    expect(s.sent.find((x) => x.topic === "porchlight/front_porch/person")).toEqual({ topic: "porchlight/front_porch/person", payload: "OFF", retain: true });
    expect(s.sent.filter((x) => !x.retain)).toEqual([]);
  });

  it("publishes changes as they happen; arrivals are events, not retained", async () => {
    const s = setup();
    await s.connect();
    s.sent.length = 0;
    const on: KindState = { on: true, since: 1, moment: "m1", check: "verified", lastSeen: 1, clearAt: null };
    s.emit({ type: "presence", at: 1, camera: "front_porch", kind: "person", state: on });
    s.emit({ type: "moment", at: 1, camera: "front_porch", event: "arrived", moment: "m1", label: "person", check: "verified" });
    expect(s.sent[0]).toEqual({ topic: "porchlight/front_porch/person", payload: "ON", retain: true });
    expect(JSON.parse(s.sent[1].payload)).toMatchObject({ moment: "m1", verified: true, url: "https://porch.example/moments/m1" });
    expect(s.sent[2].retain).toBe(false);
    expect(JSON.parse(s.sent[2].payload)).toMatchObject({ event_type: "arrived", moment: "m1", label: "person" });
  });

  it("clears retained topics the config no longer has (a removed camera) and remembers what it wrote, 0600", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-ha-"));
    const file = path.join(dir, "mqtt-announced.json");
    writeFileSync(file, JSON.stringify({ topics: ["homeassistant/binary_sensor/porchlight_old_cam_person/config", "porchlight/old_cam/person"] }));
    const s = setup({ file });
    await s.connect();
    expect(s.sent.filter((x) => x.payload === "").map((x) => x.topic).sort()).toEqual(["homeassistant/binary_sensor/porchlight_old_cam_person/config", "porchlight/old_cam/person"]);
    const saved = JSON.parse(readFileSync(file, "utf8")).topics as string[];
    expect(saved).toContain("homeassistant/binary_sensor/porchlight_front_porch_person/config");
    expect(saved).not.toContain("porchlight/old_cam/person");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("enabled: false removes every entity it ever announced (and this config's), then disconnects for good", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-ha-"));
    const file = path.join(dir, "mqtt-announced.json");
    writeFileSync(file, JSON.stringify({ topics: ["homeassistant/sensor/porchlight_gone_health/config"] }));
    const s = setup({ enabled: false, file });
    await s.connect();
    const cleared = new Set(s.sent.filter((x) => x.payload === "" && x.retain).map((x) => x.topic));
    expect(s.sent.every((x) => x.payload === "")).toBe(true); // nothing announced, only removals
    for (const e of entitiesFor(cams, { topicPrefix: "porchlight", discoveryPrefix: "homeassistant" })) {
      expect(cleared.has(e.configTopic)).toBe(true);
      for (const t of e.stateTopics) expect(cleared.has(t)).toBe(true);
    }
    expect(cleared.has("homeassistant/sensor/porchlight_gone_health/config")).toBe(true);
    expect(cleared.has("porchlight/availability")).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).topics).toEqual([]);
    expect(s.ended()).toBe(true);
    expect(s.ha.status().mode).toBe("removed");
  });

  it("writes nothing for a camera mqtt.cameras leaves out: no health or state topic that removal would never clear", async () => {
    const s = setup({ cameras: [cams[0]] }); // presence still tracks the kitchen
    await s.connect();
    s.emit({ type: "health", at: 1, camera: "kitchen", health: "offline" });
    s.emit({ type: "presence", at: 1, camera: "kitchen", kind: "person", state: { ...off, on: true } });
    expect(s.sent.filter((x) => x.topic.includes("kitchen"))).toEqual([]);
    expect(s.sent.some((x) => x.topic === "porchlight/front_porch/health")).toBe(true);
  });

  it("past MAX_TOPICS: the cameras left out get no entities and no states, and every topic written is remembered", async () => {
    const many = Array.from({ length: 30 }, (_, i) => camera(`cam_${i}`, `Cam ${i}`)) as CameraConfig[];
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-ha-"));
    const file = path.join(dir, "mqtt-announced.json");
    const s = setup({ cameras: many, states: many.map((c) => row(c.id)), file });
    await s.connect();
    const kept = s.ha.status().cameras;
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(30);
    expect(kept).toEqual(many.slice(0, kept.length).map((c) => c.id));
    const cut = many[29].id;
    s.emit({ type: "health", at: 1, camera: cut, health: "offline" });
    s.emit({ type: "presence", at: 1, camera: cut, kind: "person", state: { ...off, on: true } });
    expect(s.sent.filter((x) => x.topic.includes(`/${cut}/`) || x.topic.includes(`_${cut}_`))).toEqual([]);
    const saved = new Set(JSON.parse(readFileSync(file, "utf8")).topics as string[]);
    expect(saved.size).toBeLessThanOrEqual(MAX_TOPICS);
    for (const x of s.sent.filter((m) => m.retain)) expect(saved.has(x.topic)).toBe(true);
  });

  it("after topicPrefix changed: clears the old prefix's topics (on connect and on removal), ignores names it never writes", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-ha-"));
    const file = path.join(dir, "mqtt-announced.json");
    const old = ["oldname/availability", "oldname/front_porch/person", "oldname/front_porch/person/attributes", "oldname/front_porch/health", "homeassistant/binary_sensor/oldname_front_porch_person/config"];
    writeFileSync(file, JSON.stringify({ topics: [...old, "zigbee2mqtt/front_door/set", "homeassistant/status", 42] }));
    const s = setup({ file });
    await s.connect();
    expect(s.sent.filter((x) => x.payload === "").map((x) => x.topic).sort()).toEqual([...old].sort());
    expect(s.sent.find((x) => x.topic === "porchlight/availability")?.payload).toBe("online");
    expect(s.sent.some((x) => x.topic === "zigbee2mqtt/front_door/set" || x.topic === "homeassistant/status")).toBe(false);
    expect((JSON.parse(readFileSync(file, "utf8")).topics as string[]).some((t) => t.startsWith("oldname"))).toBe(false);

    writeFileSync(file, JSON.stringify({ topics: old }));
    const r = setup({ enabled: false, file });
    await r.connect();
    const cleared = new Set(r.sent.filter((x) => x.payload === "").map((x) => x.topic));
    for (const t of old) expect(cleared.has(t)).toBe(true);
    expect(r.ha.status().mode).toBe("removed");
    expect(pastTopic("zigbee2mqtt/front_door/set")).toBe(false);
  });

  it("only writes its own topics: prefix and prefixed discovery ids (HA's notify and other devices are refused)", () => {
    const ok = topicGuard({ topicPrefix: "porchlight", discoveryPrefix: "homeassistant" });
    expect(ok("porchlight/front_porch/person")).toBe(true);
    expect(ok("homeassistant/binary_sensor/porchlight_front_porch_person/config")).toBe(true);
    for (const bad of ["homeassistant/binary_sensor/hue_lamp/config", "homeassistant/status", "zigbee2mqtt/front_door/set", "porchlight", "homeassistant/notify/x/config", "porchlightx/a"])
      expect(ok(bad)).toBe(false);
  });

  it("never publishes ON for a hushed moment, past the 5 s timeout too (guard 1, real presence feeding the link)", async () => {
    let now = 1_795_000_000;
    const porch = camera("front_porch", "Front porch", { detect: { stream: "porch_cam" }, describe: true, onlyInZones: [], alerts: { labels: ["person"] } } as Partial<CameraConfig>);
    const track = { id: "skeleton", camera: "front_porch", label: "person", start: now, end: null, score: 0.7, box: [0, 0, 1, 1] as [number, number, number, number], zones: [] };
    const presence = createPresence({
      cameras: [porch], zones: new ZoneStore(null), holdSeconds: 30, verifyTimeoutSeconds: 5, now: () => now, log: () => {},
      tracks: () => [track],
      moments: async () => [{ id: "skeleton", cameraId: "front_porch", end: null, eventIds: ["skeleton"], objects: ["person"], severity: "alert", verdict: { status: "hushed", actual: "decoration", description: "" } }],
      claudeChecks: () => true,
    });
    const sent: { topic: string; payload: string }[] = [];
    let mo: MqttOptions | null = null;
    createHomeAssistant({
      presence, cameras: [porch], url: "mqtt://b.invalid", topicPrefix: "porchlight", discoveryPrefix: "homeassistant", enabled: true, stateFile: null, log: () => {},
      ready: presence.tick(),
      mqtt: (o) => ((mo = o), { publish: (topic, payload) => (sent.push({ topic, payload }), true), end: async () => {}, connected: true, status: () => ({ broker: "b", secure: false, connected: true, lastError: null }) }),
    });
    await new Promise((r) => setTimeout(r, 0));
    mo!.onConnect!();
    for (const dt of [1, 5, 6, 30, 300]) {
      now += dt;
      await presence.tick();
    }
    expect(sent.length).toBeGreaterThan(10);
    expect(sent.filter((x) => x.payload === "ON")).toEqual([]);
  });
});

describe("Home Assistant: what HomeHub's panels depend on", () => {
  // The wall panels' live automation (the house's front-door panel wake-up) reads this entity: its id,
  // unique_id and meaning (ON = a person Claude let through at the front door, OFF = clear, unavailable = Porchlight
  // offline) must never change. New entities are added beside it, never in its place.
  it("binary_sensor.porchlight_front_porch_person stays exactly as phase 1 made it", async () => {
    const porch = camera("front_porch", "Front porch", { sound: true }) as CameraConfig;
    for (const alarms of [false, true]) {
      const e = entitiesFor([porch], { topicPrefix: "porchlight", discoveryPrefix: "homeassistant", alarms }).find((x) => x.config.unique_id === "porchlight_front_porch_person")!;
      expect(e.configTopic).toBe("homeassistant/binary_sensor/porchlight_front_porch_person/config");
      expect(e.config).toEqual({
        name: "Person",
        unique_id: "porchlight_front_porch_person",
        default_entity_id: "binary_sensor.porchlight_front_porch_person",
        device_class: "occupancy",
        state_topic: "porchlight/front_porch/person",
        payload_on: "ON",
        payload_off: "OFF",
        json_attributes_topic: "porchlight/front_porch/person/attributes",
        availability_topic: "porchlight/availability",
        device: { identifiers: ["porchlight_front_porch"], name: "Porchlight Front porch", manufacturer: "Porchlight", model: "Outdoor camera" },
        origin: { name: "Porchlight" },
      });
    }
    const s = setup({ cameras: [porch], alarms: true, states: [row("front_porch", { smoke: off, co: off })] });
    await s.connect();
    s.emit({ type: "presence", at: 1, camera: "front_porch", kind: "person", state: { ...off, on: true, moment: "m1", check: "verified" } });
    s.emit({ type: "alarm", at: 2, camera: "front_porch", kind: "smoke", state: { ...off, on: true } });
    s.emit({ type: "presence", at: 3, camera: "front_porch", kind: "person", state: { ...off, since: 3 } });
    expect(s.sent.filter((x) => x.topic === "porchlight/front_porch/person").map((x) => [x.payload, x.retain])).toEqual([["OFF", true], ["ON", true], ["OFF", true]]);
    expect(s.opts().will).toEqual({ topic: "porchlight/availability", payload: "offline", retain: true }); // unavailable = offline
  });
});

describe("Home Assistant: smoke and CO (mqtt.alarms)", () => {
  const listening = camera("front_porch", "Front porch", { sound: true }) as CameraConfig;
  const quiet = camera("back_yard", "Back yard") as CameraConfig;

  it("off by default: no smoke or co entity, even on a camera that listens", () => {
    const ids = entitiesFor([listening], { topicPrefix: "porchlight", discoveryPrefix: "homeassistant" }).map((e) => e.config.unique_id);
    expect(ids.filter((x) => /_(smoke|co)$/.test(String(x)))).toEqual([]);
  });

  it("on: a smoke and a CO binary sensor on cameras that listen only, with HA's device classes", () => {
    const es = entitiesFor([listening, quiet], { topicPrefix: "porchlight", discoveryPrefix: "homeassistant", alarms: true });
    const alarms = es.filter((e) => /_(smoke|co)$/.test(String(e.config.unique_id)));
    expect(alarms.map((e) => [e.config.default_entity_id, e.config.device_class, e.config.state_topic])).toEqual([
      ["binary_sensor.porchlight_front_porch_smoke", "smoke", "porchlight/front_porch/smoke"],
      ["binary_sensor.porchlight_front_porch_co", "carbon_monoxide", "porchlight/front_porch/co"],
    ]);
  });

  it("publishes alarm states retained, at connect and as they change; never as an arrival event", async () => {
    const s = setup({ cameras: [listening], alarms: true, states: [row("front_porch", { smoke: off, co: off })] });
    await s.connect();
    expect(s.sent.filter((x) => x.topic === "porchlight/front_porch/smoke").map((x) => x.payload)).toEqual(["OFF"]);
    s.sent.length = 0;
    s.emit({ type: "alarm", at: 5, camera: "front_porch", kind: "smoke", state: { ...off, on: true, moment: "s1", check: "not_checked" } });
    expect(s.sent.map((x) => [x.topic, x.retain])).toEqual([["porchlight/front_porch/smoke", true], ["porchlight/front_porch/smoke/attributes", true]]);
    expect(s.sent[0].payload).toBe("ON");
    expect(s.sent.some((x) => x.topic.endsWith("/event"))).toBe(false);
  });

  it("with alarms off, an alarm event publishes nothing; turning alarms off clears their topics at the next connect", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-ha-alarm-"));
    const file = path.join(dir, "mqtt-announced.json");
    const on = setup({ cameras: [listening], alarms: true, file, states: [row("front_porch", { smoke: off, co: off })] });
    await on.connect();
    const off2 = setup({ cameras: [listening], alarms: false, file, states: [row("front_porch", { smoke: off, co: off })] });
    await off2.connect();
    const cleared = off2.sent.filter((x) => x.payload === "" && /smoke|_co\b|\/co(\/|$)/.test(x.topic)).map((x) => x.topic).sort();
    expect(cleared).toEqual([
      "homeassistant/binary_sensor/porchlight_front_porch_co/config",
      "homeassistant/binary_sensor/porchlight_front_porch_smoke/config",
      "porchlight/front_porch/co",
      "porchlight/front_porch/co/attributes",
      "porchlight/front_porch/smoke",
      "porchlight/front_porch/smoke/attributes",
    ]);
    off2.sent.length = 0;
    off2.emit({ type: "alarm", at: 5, camera: "front_porch", kind: "smoke", state: { ...off, on: true } });
    expect(off2.sent).toEqual([]);
  });

  it("alarm topics under an old prefix are ones it may clear", () => {
    expect(pastTopic("oldname/front_porch/smoke")).toBe(true);
    expect(pastTopic("oldname/front_porch/co/attributes")).toBe(true);
    expect(pastTopic("homeassistant/binary_sensor/oldname_front_porch_co/config")).toBe(true);
  });
});
