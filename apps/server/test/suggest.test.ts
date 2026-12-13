import { describe, expect, it } from "vitest";
import type { CameraConfig } from "../src/config.js";
import type { Track } from "../src/grouping.js";
import type { NotifyPayload } from "../src/notifier.js";
import { areaAround, createSuggestions, groupByPlace, insideFraction, SuggestionStore } from "../src/suggest.js";
import { type Verdict, VerdictStore } from "../src/verdicts.js";
import { ZoneStore, type Zone } from "../src/zones.js";

const NOW = 1_800_000_000;
type Box = [number, number, number, number];
// The two porch decorations of 2026-10-30 (boxes as the detector logged them)
const PUMPKIN: Box = [0.515, 0.727, 0.581, 0.933];
const SKELETON: Box = [0.101, 0.659, 0.207, 0.877];

const track = (id: string, box: Box, start: number, label = "person"): Track => ({
  id, camera: "front_porch", label, start, end: start + 20, score: 0.7, box, zones: [], snapshot: `2026-10-30/${id}.jpg`,
});
const verdict = (track: string, status: Verdict["status"]): Verdict => ({
  status, checked: "person", actual: status === "hushed" ? "object_or_decoration" : "person", description: `${status} ${track}`, model: "claude-haiku-5-5", at: NOW, track,
});

function setup(tracks: Track[], verdicts: Verdict[], zones: Zone[] = [], kept?: VerdictStore) {
  const zs = new ZoneStore(null);
  zs.set("front_porch", zones);
  const sent: [string, NotifyPayload][] = [];
  const store = new SuggestionStore(null);
  let now = NOW;
  const s = createSuggestions({
    store,
    log: { tracks: (after, before) => tracks.filter((t) => t.start >= after && t.start <= before) },
    verdicts: kept ?? { entries: () => verdicts.map((v) => [v.track!, v] as [string, Verdict]) },
    zones: zs,
    cameras: [{ id: "front_porch", name: "Front porch" } as CameraConfig],
    snapDir: "/nonexistent",
    auth: { users: () => [{ id: "avery", name: "avery", admin: true }, { id: "jo", name: "jo", admin: false }] } as never,
    notify: async (u, p) => void sent.push([u, p]),
    publicUrl: "https://pl.example",
    timeZone: "America/New_York",
    now: () => now,
    logLine: () => {},
  });
  return { s, store, zs, sent, setNow: (t: number) => (now = t) };
}

const repeats = (prefix: string, box: Box, n: number, from = NOW - 3600) =>
  Array.from({ length: n }, (_, i) => track(`${prefix}${i}`, box.map((v, k) => v + (k % 2 ? 0.002 : -0.002) * (i % 2)) as Box, from + i * 120));

describe("ignore-area suggestions", () => {
  it("groups by place and pads the area", () => {
    const g = groupByPlace([...repeats("p", PUMPKIN, 6), ...repeats("s", SKELETON, 3)]);
    expect(g.map((x) => x.tracks.length)).toEqual([6, 3]);
    const a = areaAround([PUMPKIN]);
    expect(insideFraction(PUMPKIN, a)).toBe(1);
    expect(a[0]).toBeLessThan(PUMPKIN[0]);
    expect(a[3]).toBeGreaterThan(PUMPKIN[3]);
  });

  it("suggests a spot hushed 5+ times in a day, pushes admins once, and keeps counting", async () => {
    const ts = [...repeats("p", PUMPKIN, 6), ...repeats("s", SKELETON, 4)];
    const x = setup(ts, ts.map((t) => verdict(t.id, "hushed")));
    const made = await x.s.tick();
    expect(made.map((m) => [m.label, m.count])).toEqual([["person", 6]]); // the skeleton has only 4
    expect(x.sent.map(([u, p]) => [u, p.title, p.url])).toEqual([["avery", "Front porch: ignore this spot?", `https://pl.example/settings/ignore/${made[0].id}`]]);
    ts.push(...repeats("q", PUMPKIN, 2, NOW - 300));
    const again = setup(ts, ts.map((t) => verdict(t.id, "hushed")));
    again.store.list = x.store.list;
    expect(await again.s.tick()).toEqual([]);
    expect(again.store.list[0].count).toBe(8);
    expect(again.sent).toEqual([]);
  });

  it("only counts the last day, and only Claude's hushed ones", async () => {
    const old = repeats("o", PUMPKIN, 6, NOW - 2 * 86400);
    const unsure = repeats("u", SKELETON, 6);
    const x = setup([...old, ...unsure], [...old.map((t) => verdict(t.id, "hushed")), ...unsure.map((t) => verdict(t.id, "unsure"))]);
    expect(await x.s.tick()).toEqual([]);
  });

  it("reads the per-track verdicts too (PR 81): people hushed by their own check under a car's key count, once each", async () => {
    // what verifier.ts stores: the moment's verdict (about the car), its track copy, and the person's own check
    const people = repeats("p", PUMPKIN, 5);
    const store = new VerdictStore(null);
    people.forEach((t, i) => {
      const car = { ...verdict(`c${i}`, "verified"), checked: "car", actual: "car" };
      store.set(`m${i}`, car, `track:c${i}`);
      store.set(`track:${t.id}`, { ...verdict(t.id, "hushed"), extra: true });
    });
    const x = setup(people, [], [], store);
    expect((await x.s.tick()).map((m) => m.count)).toEqual([5]);
    // a person their own check verified at that spot holds it back like any verified one
    store.set("track:real", { ...verdict("real", "verified"), extra: true });
    const w = setup([...people, track("real", PUMPKIN, NOW - 7200)], [], [], store);
    expect(await w.s.tick()).toEqual([]);
  });

  it("a decoration tracked several times in one visit counts once (PR 88: every uncovered person track gets its own check)", async () => {
    // 4 visits; in each, the moment's verdict is about a car and the skeleton was tracked 3 times, each hushed by its own check
    const store = new VerdictStore(null);
    const tracks: Track[] = [];
    for (let v = 0; v < 4; v++) {
      const at = NOW - 3600 + v * 600;
      store.set(`m${v}`, { ...verdict(`c${v}`, "verified"), checked: "car", actual: "car" }, `track:c${v}`);
      for (let k = 0; k < 3; k++) {
        const t = track(`s${v}_${k}`, SKELETON, at + k * 8);
        tracks.push(t);
        store.set(`track:${t.id}`, { ...verdict(t.id, "hushed"), extra: true });
      }
    }
    expect(await setup(tracks, [], [], store).s.tick()).toEqual([]); // 4 visits, under 5 (12 tracks before)
    // a fifth visit makes 5
    const t = track("s4_0", SKELETON, NOW - 600);
    store.set(`track:${t.id}`, { ...verdict(t.id, "hushed"), extra: true });
    expect((await setup([...tracks, t], [], [], store).s.tick()).map((m) => m.count)).toEqual([5]);
  });

  it("a real dog Claude hushed as a person is no false detection: never counted, and it holds the spot back", async () => {
    // the verifier marks these otherKind (is_real true, actual dog for a person)
    const dog = (t: Track) => ({ ...verdict(t.id, "hushed"), actual: "dog", otherKind: true as const });
    const deck = repeats("d", PUMPKIN, 6);
    const x = setup(deck, deck.map(dog));
    expect(await x.s.tick()).toEqual([]);
    // decorations there would make a suggestion, but a real dog at that spot holds it back (the mask hides every label)
    const fake = repeats("p", PUMPKIN, 6);
    const pet = track("pet", [0.52, 0.74, 0.575, 0.925], NOW - 3 * 86400);
    const y = setup([...fake, pet], [...fake.map((t) => verdict(t.id, "hushed")), dog(pet)]);
    expect(await y.s.tick()).toEqual([]);
    // what isn't a real thing still counts: a decoration, a vague "package", or a person Claude called not real
    for (const actual of ["object_or_decoration", "package", "person"]) {
      const z = setup(fake, fake.map((t) => ({ ...verdict(t.id, "hushed"), actual })));
      expect((await z.s.tick()).map((m) => m.count)).toEqual([6]);
    }
  });

  it("an ordinary \"not a person, it's a dog\" hush (is_real false) counts and holds nothing back, as before", async () => {
    // 189 of these on the reference install in 30 days: Claude said no person was there and named the dog. Only otherKind hushes are real.
    const notReal = (t: Track) => ({ ...verdict(t.id, "hushed"), actual: "dog" });
    const deck = repeats("d", PUMPKIN, 6);
    expect((await setup(deck, deck.map(notReal)).s.tick()).map((m) => m.count)).toEqual([6]);
    const fake = repeats("p", PUMPKIN, 6);
    const pet = track("pet", [0.52, 0.74, 0.575, 0.925], NOW - 3 * 86400);
    expect((await setup([...fake, pet], [...fake.map((t) => verdict(t.id, "hushed")), notReal(pet)]).s.tick()).length).toBe(1);
  });

  it("never suggests where Claude verified a real one in the last 14 days", async () => {
    const fake = repeats("p", PUMPKIN, 6);
    const person = track("real", [0.52, 0.74, 0.575, 0.925], NOW - 10 * 86400); // someone standing right there
    const x = setup([...fake, person], [...fake.map((t) => verdict(t.id, "hushed")), verdict("real", "verified")]);
    expect(await x.s.tick()).toEqual([]);
    const walking = track("walk", [0.45, 0.3, 0.6, 0.95], NOW - 86400); // a taller person mostly outside the area
    const y = setup([...fake, walking], [...fake.map((t) => verdict(t.id, "hushed")), verdict("walk", "verified")]);
    expect((await y.s.tick()).length).toBe(1);
  });

  it("skips spots an ignore area already covers", async () => {
    const fake = repeats("p", PUMPKIN, 6);
    const mask: Zone = { id: "ignore_x", kind: "mask", name: "x", points: [[0.5, 0.7], [0.6, 0.7], [0.6, 0.95], [0.5, 0.95]], labels: [], alert: false, minSize: 0, dwellSeconds: 0, sensitivity: "normal" };
    const x = setup(fake, fake.map((t) => verdict(t.id, "hushed")), [mask]);
    expect(await x.s.tick()).toEqual([]);
    const privacy = setup(fake, fake.map((t) => verdict(t.id, "hushed")), [{ ...mask, kind: "privacy" }]); // an ignore area too
    expect(await privacy.s.tick()).toEqual([]);
  });

  it("adds it as a rectangle ignore area, or leaves it alone for 30 days", async () => {
    const fake = repeats("p", PUMPKIN, 6);
    const x = setup(fake, fake.map((t) => verdict(t.id, "hushed")));
    const [sug] = await x.s.tick();
    const mask = x.s.add(sug.id, "avery");
    expect(mask).toMatchObject({ id: "ignore_auto_1", kind: "mask", name: "Not a person (Jan 15)" });
    expect(x.zs.get("front_porch")).toHaveLength(1);
    expect(() => x.s.add(sug.id, "avery")).toThrow("Already added");
    expect(await x.s.tick()).toEqual([]); // the new mask covers it now

    const y = setup(fake, fake.map((t) => verdict(t.id, "hushed")));
    const [sug2] = await y.s.tick();
    y.s.dismiss(sug2.id, "avery");
    y.store.list.find((s) => s.id === sug2.id)!.status = "dismissed";
    expect(await y.s.tick()).toEqual([]);
    y.setNow(NOW + 31 * 86400);
    expect(y.store.list).toHaveLength(1);
  });
});
