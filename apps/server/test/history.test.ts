import { afterEach, describe, expect, it } from "vitest";
import { History, historySync, KEEP_DAYS } from "../src/history.js";
import { moment } from "./memory-source.js";

const NOW = 1_792_100_000;
let h: History;
afterEach(() => h?.close());

const porch = (id: string, start: number, extra: Parameters<typeof moment>[0] = {}) =>
  moment({ id, cameraId: "front_porch", cameraName: "Front porch", start, end: start + 20, objects: ["person"], ...extra });

describe("history", () => {
  it("finds moments by person, thing and camera", () => {
    h = new History(":memory:");
    h.upsert([
      porch("a", NOW - 100, { who: ["Alex"], title: "Alex" }),
      porch("b", NOW - 200, { who: ["Sam", "Alex"], objects: ["person", "dog"] }),
      porch("c", NOW - 300),
      moment({ id: "d", cameraId: "back_yard", cameraName: "Back yard", start: NOW - 50, objects: ["dog"] }),
      porch("e", NOW - 400, { who: ["Alex"], verdict: { status: "hushed", actual: "none", description: "a decoration" } }),
    ]);
    const all = ["front_porch", "back_yard"];
    expect(h.query({ person: "alex", cameras: all }).map((r) => r.id)).toEqual(["a", "b"]); // newest first, hushed left out
    expect(h.query({ person: "Alex", cameras: all, hushed: true }).map((r) => r.id)).toEqual(["a", "b", "e"]);
    expect(h.query({ label: "dog", cameras: all }).map((r) => r.id)).toEqual(["d", "b"]);
    expect(h.query({ label: "dog", cameras: ["front_porch"] }).map((r) => r.id)).toEqual(["b"]); // camera access
    expect(h.query({ person: "*", cameras: all, after: NOW - 150 }).map((r) => r.id)).toEqual(["a"]);
    expect(h.query({ cameras: [] })).toEqual([]);
    expect(h.total({ person: "Alex", cameras: all })).toBe(2);
    expect(h.total({ cameras: all, hushed: true })).toBe(5);
    expect(h.query({ person: "Alex", cameras: all })[0]).toMatchObject({ title: "Alex", who: ["Alex"], cameraName: "Front porch" });
    expect(h.facets(all, NOW - 1000)).toEqual({
      people: [{ name: "Alex", count: 2, last: NOW - 100 }, { name: "Sam", count: 1, last: NOW - 200 }],
      labels: [{ label: "person", count: 3 }, { label: "dog", count: 2 }],
    });
  });

  it("updates names after the fact and forgets what the files dropped", () => {
    h = new History(":memory:");
    h.upsert([porch("a", NOW - 100), porch("b", NOW - 7200)]);
    h.upsert([porch("a", NOW - 100, { who: ["Sam"] })]);
    expect(h.query({ person: "Sam", cameras: ["front_porch"] }).map((r) => r.id)).toEqual(["a"]);
    h.forgetMissing(NOW - 10_000, NOW, new Set(["a"]), new Set(["front_porch"]));
    expect(h.count()).toBe(1);
    h.prune(NOW);
    expect(h.count()).toBe(0);
  });

  it("syncs from the moments, keeps rows older than the window, and never wipes on an empty read", async () => {
    h = new History(":memory:");
    const old = Date.now() / 1000 - 30 * 86400; // outside the window: video gone, history kept
    h.upsert([porch("old", old, { who: ["Alex"] }), porch("stale", Date.now() / 1000 - 2 * 86400)]);
    let current = [porch("new", Date.now() / 1000 - 7200, { who: ["Sam"] })];
    const sync = historySync({ history: h, moments: async () => current, windowDays: 13 });
    await sync(13);
    expect(h.query({ cameras: ["front_porch"] }).map((r) => r.id)).toEqual(["new", "old"]); // "stale" left the files
    current = [];
    await sync(13);
    expect(h.count()).toBe(2);
    h.upsert([porch("ancient", Date.now() / 1000 - (KEEP_DAYS + 1) * 86400)]);
    current = [porch("new", Date.now() / 1000 - 7200)];
    await sync(13);
    expect(h.query({ cameras: ["front_porch"] }).map((r) => r.id)).toEqual(["new", "old"]); // older than a year: pruned
  });

  // FEAT-15: a camera removed from the config (no moments read) lost its last 13 days of history
  it("forgets only on cameras the read returned moments for", async () => {
    h = new History(":memory:");
    const t = Date.now() / 1000 - 7200;
    h.upsert([porch("p1", t), moment({ id: "g1", cameraId: "garage", cameraName: "Garage", start: t })]);
    const sync = historySync({ history: h, moments: async () => [porch("p2", t + 60)], windowDays: 13 });
    await sync(13);
    expect(h.query({ cameras: ["front_porch", "garage"] }).map((r) => r.id).sort()).toEqual(["g1", "p2"]);
  });

  // FEAT-14: a 13-day sync asked for during a 1-day one just waited for the 1-day one
  it("runs a wider sync asked for while a narrower one runs, once, afterwards", async () => {
    h = new History(":memory:");
    const afters: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sync = historySync({ history: h, moments: async (after) => (afters.push(after), afters.length === 1 && (await gate), []), windowDays: 13 });
    const first = sync(1);
    const wide = [sync(13), sync(5), sync(1)];
    release();
    await Promise.all([first, ...wide]);
    expect(afters).toHaveLength(2);
    expect(Date.now() / 1000 - afters[1]).toBeGreaterThan(12.9 * 86400);
  });
});
