import { describe, expect, it } from "vitest";
import { createAlarmAlerts } from "../src/alarms.js";
import type { CameraConfig } from "../src/config.js";
import type { NotifyPayload } from "../src/notifier.js";
import { memorySource, moment } from "./memory-source.js";

const NOW = 1_800_000_000;
const cameras: CameraConfig[] = [
  { id: "front_porch", name: "Front porch", live: { tile: "a", full: "a" }, indoor: false, describe: true, sound: true } as CameraConfig,
  { id: "back_yard", name: "Back yard", live: { tile: "b", full: "b" }, indoor: false, describe: true } as CameraConfig,
];

function setup(moments: ReturnType<typeof moment>[], fail = false) {
  let t = NOW;
  const sent: NotifyPayload[] = [];
  const a = createAlarmAlerts({
    cameras,
    source: memorySource(moments),
    send: async (p) => {
      if (fail) throw new Error("no device");
      sent.push(p);
    },
    publicUrl: "https://pl.example/",
    now: () => t,
    log: () => {},
  });
  return { a, sent, later: (s: number) => (t += s) };
}

describe("alarm alerts", () => {
  it("pushes a smoke alarm once, then once more if it's still sounding two minutes later", async () => {
    const s = setup([moment({ id: "s1", cameraId: "front_porch", start: NOW - 5, end: null, objects: ["smoke_alarm"], eventIds: ["s1"] })]);
    expect(await s.a.tick()).toBe(1);
    expect(s.sent[0]).toMatchObject({ title: "Smoke alarm sounding", camera: "front_porch", label: "smoke_alarm", url: "https://pl.example/moments/s1" });
    expect(s.sent[0].message).toContain("Front porch camera's microphone");
    expect(await s.a.tick()).toBe(0);
    s.later(121);
    expect(await s.a.tick()).toBe(1);
    expect(s.sent[1].title).toBe("Smoke alarm still sounding");
    s.later(300);
    expect(await s.a.tick()).toBe(0);
  });

  it("names CO alarms, ignores other moments, old alarms and cameras without sound", async () => {
    const s = setup([
      moment({ id: "c1", cameraId: "front_porch", start: NOW - 30, end: NOW - 10, objects: ["co_alarm"], eventIds: ["c1"] }),
      moment({ id: "p1", cameraId: "front_porch", start: NOW - 30, objects: ["person"] }),
      moment({ id: "old", cameraId: "front_porch", start: NOW - 3600, objects: ["smoke_alarm"], eventIds: ["old"] }),
      moment({ id: "y1", cameraId: "back_yard", start: NOW - 30, objects: ["smoke_alarm"], eventIds: ["y1"] }),
    ]);
    await s.a.tick();
    expect(s.sent.map((p) => [p.moment_id, p.title])).toEqual([["c1", "CO alarm sounding"]]);
  });

  it("keeps trying when nobody got it", async () => {
    const s = setup([moment({ id: "s1", cameraId: "front_porch", start: NOW - 5, end: null, objects: ["smoke_alarm"], eventIds: ["s1"] })], true);
    expect(await s.a.tick()).toBe(0);
    expect(await s.a.tick()).toBe(0); // tried again, not marked sent
  });

  // CORE-15: a failing alarm push backs off (3, 6, 12, 24, then every 30 s) instead of every 3 s pass for 10 min.
  it("backs off between failed tries, and sends once it can", async () => {
    let tries = 0;
    let fail = true;
    let t = NOW;
    const a = createAlarmAlerts({
      cameras, source: memorySource([moment({ id: "s1", cameraId: "front_porch", start: NOW - 5, end: null, objects: ["smoke_alarm"], eventIds: ["s1"] })]),
      send: async () => {
        tries++;
        if (fail) throw new Error("no device");
      },
      publicUrl: "https://pl.example/", now: () => t, log: () => {},
    });
    for (let i = 0; i < 150; i++) {
      await a.tick();
      t += 3;
    }
    expect(tries).toBeGreaterThan(5);
    expect(tries).toBeLessThan(25); // 450 s of passes; every pass would be 150
    fail = false;
    t += 30;
    expect(await a.tick()).toBe(1);
  });
});
