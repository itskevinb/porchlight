import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AGAIN_QUIET, createAlarmAlerts } from "../src/alarms.js";
import type { CameraConfig, Config } from "../src/config.js";
import { EventLog, utcDay } from "../src/eventlog.js";
import { MAX_OPEN_SECONDS, type Track } from "../src/grouping.js";
import type { NotifyPayload } from "../src/notifier.js";
import { ReviewedStore } from "../src/reviewed.js";
import { detectorSource } from "../src/source.js";
import { ZoneStore } from "../src/zones.js";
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
    // it stopped before the app saw it (sounded while the app was down): said so, not "sounding"
    expect(s.sent.map((p) => [p.moment_id, p.title])).toEqual([["c1", "CO alarm went off"]]);
    expect(s.sent[0].message).toContain("it has stopped");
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

  // Public review 5.1: three ways a real alarm got no push.
  describe("never loses an alarm", () => {
    const porch = { ...cameras[0], alerts: { labels: ["person"] }, onlyInZones: [] } as unknown as CameraConfig;
    const config = { momentGapSeconds: 30, detectDir: "/nonexistent", cameras: [porch] } as unknown as Config;
    const alarm = (id: string, start: number, end: number | null, quiet?: number, heard?: number): Track => ({
      id, camera: "front_porch", label: "smoke_alarm", start, end, score: 1, box: [0, 0, 1, 1], zones: [], kind: "sound",
      ...(quiet !== undefined ? { quiet } : {}),
      ...(heard !== undefined ? { heard } : {}),
    });
    function real(tracks: () => Track[], fail: (p: NotifyPayload) => boolean = () => false, o: { file?: string; t?: number } = {}) {
      let t = o.t ?? NOW;
      const sent: NotifyPayload[] = [];
      const afters: number[] = [];
      const source = detectorSource({ config, zones: new ZoneStore(null), reviewed: new ReviewedStore(null), now: () => t, log: { tracks: () => tracks() } });
      const list = source.list.bind(source);
      source.list = (q) => (afters.push(q.after! - t), list(q));
      const a = createAlarmAlerts({
        cameras: [porch], source, publicUrl: "https://pl.example", now: () => t, log: () => {}, file: o.file,
        send: async (p) => {
          if (fail(p)) throw new Error("APNs 503");
          sent.push(p);
        },
      });
      return { a, sent, afters, at: (x: number) => (t = x) };
    }

    it("pushes an alarm still sounding after a restart, if it began within two hours (MAX_OPEN_SECONDS)", async () => {
      const s = real(() => [alarm("s1", NOW - 15 * 60, null)]);
      expect(await s.a.tick()).toBe(1);
      expect(s.sent.map((p) => [p.moment_id, p.title])).toEqual([["s1", "Smoke alarm sounding"]]);
    });

    it("but not one that stopped more than ten minutes ago", async () => {
      const s = real(() => [alarm("old", NOW - 40 * 60, NOW - 11 * 60), alarm("recent", NOW - 10 * 60, NOW - 2 * 60)]);
      await s.a.tick();
      expect(s.sent.map((p) => p.moment_id)).toEqual(["recent"]);
    });

    it("tries a failed still-sounding reminder again until it goes", async () => {
      let down = false;
      const s = real(() => [alarm("s1", NOW - 5, null)], () => down);
      expect(await s.a.tick()).toBe(1);
      down = true;
      s.at(NOW + 121);
      expect(await s.a.tick()).toBe(0);
      down = false;
      s.at(NOW + 125);
      expect(await s.a.tick()).toBe(1);
      expect(s.sent.map((p) => p.title)).toEqual(["Smoke alarm sounding", "Smoke alarm still sounding"]);
      s.at(NOW + 400);
      expect(await s.a.tick()).toBe(0);
    });

    it("pushes again when the alarm stops and starts again inside the moment gap, with its own reminder", async () => {
      // hushed at NOW + 130 (the sound service ends it 20 s after its last beeps), sounding again 25 s later: the new
      // alarm joins the same moment
      let tracks = [alarm("s1", NOW - 5, null)];
      const s = real(() => tracks);
      await s.a.tick();
      s.at(NOW + 125);
      await s.a.tick(); // still sounding
      tracks = [alarm("s1", NOW - 5, NOW + 130)];
      s.at(NOW + 150);
      expect(await s.a.tick()).toBe(0);
      tracks = [alarm("s1", NOW - 5, NOW + 130), alarm("s2", NOW + 155, null)];
      s.at(NOW + 165);
      expect(await s.a.tick()).toBe(1);
      expect(s.sent.at(-1)).toMatchObject({ moment_id: "s1", title: "Smoke alarm sounding again" });
      expect(await s.a.tick()).toBe(0);
      s.at(NOW + 165 + 121);
      expect(await s.a.tick()).toBe(1);
      expect(s.sent.map((p) => p.title)).toEqual(["Smoke alarm sounding", "Smoke alarm still sounding", "Smoke alarm sounding again", "Smoke alarm still sounding"]);
    });

    // PR 75 review: a decoder restart or a bark over a few groups ends the alarm while it keeps beeping; the sound
    // service's new alarm says it heard the beeps just before (`quiet`), so it's the same alarm going on, not "again".
    it("doesn't push 'again' when the alarm only flapped, and still sends its reminder", async () => {
      let tracks = [alarm("s1", NOW - 5, null)];
      const s = real(() => tracks);
      expect(await s.a.tick()).toBe(1);
      tracks = [alarm("s1", NOW - 5, NOW + 40), alarm("s2", NOW + 45, null, 1.5)];
      s.at(NOW + 50);
      expect(await s.a.tick()).toBe(0);
      s.at(NOW + 53);
      expect(await s.a.tick()).toBe(0);
      s.at(NOW + 121);
      expect(await s.a.tick()).toBe(1);
      expect(s.sent.map((p) => p.title)).toEqual(["Smoke alarm sounding", "Smoke alarm still sounding"]);
      // and a third flap after the reminder: nothing
      tracks = [...tracks.slice(0, 1), alarm("s2", NOW + 45, NOW + 140, 1.5), alarm("s3", NOW + 150, null, 3)];
      s.at(NOW + 160);
      expect(await s.a.tick()).toBe(0);
    });

    // PR 86 secondary review: a slowed CO alarm's track stays open 144 s after its last group (SLOW_HOLD), past REMIND,
    // so one that stopped right after its first push said "still sounding" two minutes after its last beep.
    it("says 'still sounding' only once a group newer than its push was heard", async () => {
      let tracks = [alarm("c1", NOW - 62, null, undefined, NOW - 1.5)];
      const s = real(() => tracks);
      expect(await s.a.tick()).toBe(1);
      s.at(NOW + 125); // still open (held), nothing heard since the push
      expect(await s.a.tick()).toBe(0);
      tracks = [alarm("c1", NOW - 62, NOW - 1.5, undefined, NOW - 1.5)];
      s.at(NOW + 145);
      expect(await s.a.tick()).toBe(0);
      expect(s.sent.map((p) => p.title)).toEqual(["Smoke alarm sounding"]);

      let more = [alarm("c2", NOW - 62, null, undefined, NOW - 1.5)];
      const r = real(() => more);
      await r.a.tick();
      more = [alarm("c2", NOW - 62, null, undefined, NOW + 59)]; // its next group, a minute later
      r.at(NOW + 121);
      expect(await r.a.tick()).toBe(1);
      expect(r.sent.map((p) => p.title)).toEqual(["Smoke alarm sounding", "Smoke alarm still sounding"]);
    });

    it("reads the sound service's heard records into its track, and no unknown record makes a track", () => {
      const dir = mkdtempSync(path.join(tmpdir(), "heard-"));
      mkdirSync(path.join(dir, "events"));
      const base = { id: "c1", camera: "front_porch", label: "co_alarm", start: NOW, score: 1, box: [0, 0, 1, 1], kind: "sound" };
      writeFileSync(path.join(dir, "events", `${utcDay(NOW)}.jsonl`), [
        { ...base, type: "start", heard: NOW + 0.7, quiet: 30 },
        { ...base, type: "heard", heard: NOW + 61.4 },
        { ...base, type: "heard", heard: NOW + 30 }, // never goes back
        { ...base, id: "x1", type: "later-kind" },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n");
      const tracks = new EventLog(dir).tracks(NOW - 1, NOW + 1);
      expect(tracks.map((t) => [t.id, t.end, t.heard, t.quiet])).toEqual([["c1", null, NOW + 61.4, 30]]);
    });

    it("pushes 'again' after real quiet, or when the sound service doesn't say", async () => {
      for (const quiet of [AGAIN_QUIET, 24, undefined]) {
        let tracks = [alarm("s1", NOW - 5, null)];
        const s = real(() => tracks);
        await s.a.tick();
        tracks = [alarm("s1", NOW - 5, NOW + 10), alarm("s2", NOW + 35, null, quiet)];
        s.at(NOW + 40);
        expect(await s.a.tick()).toBe(1);
        expect(s.sent.at(-1)?.title).toBe("Smoke alarm sounding again");
      }
    });

    it("a failing reminder never holds back an 'again'", async () => {
      let tracks = [alarm("s1", NOW - 5, null)];
      const s = real(() => tracks, (p) => p.title.includes("still"));
      await s.a.tick();
      for (let x = NOW + 121; x < NOW + 200; x += 3) {
        s.at(x);
        await s.a.tick(); // the reminder fails and backs off
      }
      tracks = [alarm("s1", NOW - 5, NOW + 180), alarm("s2", NOW + 200, null, 15)];
      s.at(NOW + 202);
      expect(await s.a.tick()).toBe(1);
      expect(s.sent.at(-1)?.title).toBe("Smoke alarm sounding again");
    });

    it("an app restart soon after an alarm stopped doesn't push it again", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "alarms-"));
      const file = path.join(dir, "alarms-sent.json");
      let tracks = [alarm("s1", NOW - 5, null)];
      const before = real(() => tracks, undefined, { file });
      expect(await before.a.tick()).toBe(1);
      tracks = [alarm("s1", NOW - 5, NOW + 60)];
      before.at(NOW + 70);
      await before.a.tick();
      expect(JSON.parse(readFileSync(file, "utf8")).s1).toMatchObject({ tracks: ["s1"], end: NOW + 60 });
      // restarted 5 minutes after it stopped
      const after = real(() => tracks, undefined, { file, t: NOW + 360 });
      expect(await after.a.tick()).toBe(0);
      // without what was pushed, it would have said it went off (never "sounding" for a stopped alarm)
      const forgot = real(() => tracks, undefined, { t: NOW + 360 });
      expect(await forgot.a.tick()).toBe(1);
      expect(forgot.sent[0].title).toBe("Smoke alarm went off");
    });

    it("starts as if nothing was pushed when its file can't be read", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "alarms-"));
      const file = path.join(dir, "alarms-sent.json");
      mkdirSync(file); // EISDIR on read and on save
      const s = real(() => [alarm("s1", NOW - 5, null)], undefined, { file });
      expect(await s.a.tick()).toBe(1);
    });

    it("reads back two hours once, then only as far as it needs", async () => {
      let tracks = [alarm("s1", NOW - 20 * 60, null)];
      const s = real(() => tracks);
      await s.a.tick();
      s.at(NOW + 3);
      await s.a.tick();
      expect(s.afters[0]).toBe(-MAX_OPEN_SECONDS - 60);
      expect(s.afters[1]).toBe(-20 * 60 - 3 - 60); // back to the open alarm it pushed
      tracks = [alarm("s1", NOW - 20 * 60, NOW - 60)];
      s.at(NOW + 15 * 60);
      await s.a.tick();
      s.at(NOW + 15 * 60 + 3);
      await s.a.tick();
      expect(s.afters.at(-1)).toBe(-10 * 60 - 60); // it ended over ten minutes ago: MAX_AGE
    });

    it("pushes a re-trigger of a long alarm whose moment began over ten minutes ago", async () => {
      let tracks = [alarm("s1", NOW - 12 * 60, null)];
      const s = real(() => tracks);
      await s.a.tick();
      tracks = [alarm("s1", NOW - 12 * 60, NOW), alarm("s2", NOW + 25, null)];
      s.at(NOW + 35);
      expect(await s.a.tick()).toBe(1);
      expect(s.sent.at(-1)?.title).toBe("Smoke alarm sounding again");
    });
  });
});
