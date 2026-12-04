import { describe, expect, it } from "vitest";
import { AskBusy, createAsk, momentLine, stamp, systemPrompt, type Asker, type AskCamera } from "../src/asker.js";
import type { Moment } from "../src/moments.js";

const NOW = 1_792_090_000; // Thu Oct 15 2026 14:46:40 EDT
const TZ = "America/New_York";
const cams: AskCamera[] = [
  { id: "front_porch", name: "Front porch", indoor: false, describe: true, note: "the front porch" },
  { id: "kitchen", name: "Kitchen", indoor: true, describe: false },
];
const moment = (over: Partial<Moment> = {}): Moment => ({
  id: "m1", cameraId: "front_porch", cameraName: "Front porch", start: NOW - 600, end: NOW - 540, severity: "alert", reviewed: false,
  objects: ["person"], zones: [], title: "Person", eventIds: ["e1"], ...over,
});

describe("moment lines", () => {
  it("formats local time", () => {
    expect(stamp(NOW, TZ)).toBe("Thu Oct 15 14:46");
  });

  it("includes the verdict and description", () => {
    const line = momentLine(3, moment({ verdict: { status: "verified", actual: "person", description: "A courier leaves a box." } }), TZ);
    expect(line).toBe('#3 | Thu Oct 15 14:36 | 60s | Front porch | person | alert | Claude: real: "A courier leaves a box."');
  });

  it("marks hushed moments and what they looked like", () => {
    const line = momentLine(1, moment({ verdict: { status: "hushed", actual: "object_or_decoration", description: "A ghost decoration sways." } }), TZ);
    expect(line).toContain('Claude: probably NOT real (looked like object or decoration): "A ghost decoration sways."');
  });

  it("handles ongoing, unchecked, zoned moments", () => {
    const line = momentLine(2, moment({ end: null, severity: "detection", objects: ["dog"], zones: ["yard"], cameraName: "Kitchen" }), TZ);
    expect(line).toBe("#2 | Thu Oct 15 14:36 | still happening | Kitchen | dog | zone yard");
  });

  it("system prompt says which cameras are described", () => {
    const s = systemPrompt(cams, TZ, NOW, NOW - 7 * 86400, 2);
    expect(s).toContain("Front porch (the front porch): outdoor; each moment checked and described");
    expect(s).toContain("Kitchen: indoor; detector labels only");
    expect(s).toContain("2 moments");
    expect(s).toContain("24-hour HH:MM");
    expect(s).not.toContain("am/pm'");
  });

  it("mentions delivery checks only for cameras that have them", () => {
    expect(systemPrompt(cams, TZ, NOW, NOW, 0)).toContain("Packages: only the descriptions say.");
    const s = systemPrompt([...cams, { id: "door", name: "Side door", indoor: false, describe: true, deliveries: true }], TZ, NOW, NOW, 0);
    expect(s).toContain("on Side door every real visit gets a delivery check");
    expect(s).not.toContain("family");
  });

  it("asks for am/pm times when the person uses a 12-hour clock", () => {
    const s = systemPrompt(cams, TZ, NOW, NOW - 7 * 86400, 2, false, true);
    expect(s).toContain("12-hour clock: always write times with am/pm");
    expect(s).toContain("'2:31 pm'");
  });
});

function setup(result = { answer: " The courier came at 3:16 pm. ", moments: [2, 2, 9, 0] }, maxPerHour = 30) {
  const seen: { system: string; user: string }[] = [];
  let t = NOW;
  const asker: Asker = {
    model: "m",
    async ask(system, user) {
      seen.push({ system, user });
      return result;
    },
  };
  const list = [moment({ id: "old", start: NOW - 3600 }), moment({ id: "new", start: NOW - 60 }), moment({ id: "mid", start: NOW - 1800 })];
  let asked = 0;
  const ask = createAsk({
    asker, cameras: cams, days: 7, maxLines: 1500, maxPerHour, timeZone: TZ, now: () => t,
    moments: async (after) => {
      asked = after;
      return list;
    },
  });
  return { ask, seen, after: () => asked, tick: (s: number) => (t += s) };
}

describe("createAsk", () => {
  it("numbers moments newest first and maps citations back", async () => {
    const s = setup();
    const r = await s.ask("Did a package come?");
    expect(s.after()).toBe(NOW - 7 * 86400);
    expect(s.seen[0].user).toMatch(/#1 .*\n#2 .*\n#3 /);
    expect(s.seen[0].user.endsWith("Question: Did a package come?")).toBe(true);
    // #2 is "mid"; duplicates and out-of-range numbers are dropped
    expect(r.moments.map((m) => m.id)).toEqual(["mid"]);
    expect(r.answer).toBe("The courier came at 3:16 pm.");
    expect(r.considered).toBe(3);
  });

  it("caps the log at maxLines and reports how far back it reached", async () => {
    const s = setup();
    const ask = createAsk({
      asker: { model: "m", ask: async () => ({ answer: "x", moments: [] }) }, cameras: cams, days: 7, maxLines: 2, maxPerHour: 5,
      timeZone: TZ, now: () => NOW,
      moments: async () => [moment({ id: "a", start: NOW - 10 }), moment({ id: "b", start: NOW - 20 }), moment({ id: "c", start: NOW - 30 })],
    });
    const r = await ask("anything?");
    expect(r.considered).toBe(2);
    expect(r.since).toBe(NOW - 20);
    expect(s.seen).toHaveLength(0);
  });

  // FEAT-5: the newest maxLines were taken across every camera and only then filtered, so a busy camera the person
  // can't see pushed theirs out while Claude was told the log covered the whole week
  it("limits the log after keeping only the person's cameras", async () => {
    const list = [
      moment({ id: "k1", cameraId: "kitchen", start: NOW - 10 }),
      moment({ id: "k2", cameraId: "kitchen", start: NOW - 20 }),
      moment({ id: "p1", cameraId: "front_porch", start: NOW - 3 * 86400 }),
    ];
    const ask = createAsk({
      asker: { model: "m", ask: async () => ({ answer: "x", moments: [] }) }, cameras: cams, days: 7, maxLines: 2, maxPerHour: 5,
      timeZone: TZ, now: () => NOW,
      // like app.ts: the newest `limit` of the cameras asked for
      moments: async (_after, cameras) => list.filter((m) => !cameras || cameras.has(m.cameraId)).slice(0, 2),
    });
    const r = await ask("anyone on the porch?", ["front_porch"]);
    expect(r.considered).toBe(1);
    expect(r.since).toBe(NOW - 7 * 86400);
  });

  it("enforces the hourly limit", async () => {
    const s = setup(undefined, 2);
    await s.ask("one?");
    await s.ask("two?");
    await expect(s.ask("three?")).rejects.toBeInstanceOf(AskBusy);
    s.tick(3601);
    await expect(s.ask("four?")).resolves.toBeTruthy();
  });
});

describe("find_by_look", () => {
  const log = [moment({ id: "a", start: NOW - 60 }), moment({ id: "b", start: NOW - 120 })];
  const truck = moment({ id: "truck", start: NOW - 5 * 86400, objects: ["car"], title: "Car" });

  function withLook(script: (tools: Parameters<Asker["ask"]>[2]) => Promise<{ answer: string; moments: number[] }>) {
    const seen: { system: string; query?: string; camera?: string }[] = [];
    const asker: Asker = {
      model: "m",
      async ask(system, _user, tools) {
        seen.push({ system });
        return script(tools);
      },
    };
    const ask = createAsk({
      asker, cameras: cams, days: 7, maxLines: 1500, maxPerHour: 30, timeZone: TZ, now: () => NOW,
      moments: async () => log,
      look: async (query, cameras) => {
        seen.push({ system: "", query, camera: cameras.join(",") });
        return [
          { moment: truck, score: 0.31 },
          { moment: log[1], score: 0.22 },
        ];
      },
    });
    return { ask, seen };
  }

  it("returns log lines with scores, numbering moments the log didn't list after it, and lets Claude cite them", async () => {
    let text = "";
    const { ask, seen } = withLook(async (tools) => {
      expect(tools?.map((t) => t.name)).toEqual(["find_by_look"]);
      text = await tools![0].run({ query: "white pickup truck", camera: "all" });
      return { answer: "A white pickup came Saturday.", moments: [3, 2] };
    });
    const r = await ask("when was the white pickup here?");
    expect(seen[1]).toMatchObject({ query: "white pickup truck", camera: "front_porch,kitchen" });
    expect(text.split("\n")[0]).toMatch(/^#3 \| .* \| car \| alert \| similarity 0\.31$/);
    expect(text.split("\n")[1]).toMatch(/^#2 \| .* similarity 0\.22$/); // already in the log: keeps its number
    expect(r.moments.map((m) => m.id)).toEqual(["truck", "b"]);
    expect(seen[0].system).toContain("call find_by_look");
  });

  it("passes one camera through, and rejects bad input", async () => {
    const { ask, seen } = withLook(async (tools) => {
      await tools![0].run({ query: "red car", camera: "front_porch" });
      await expect(tools![0].run({ query: "" })).rejects.toThrow();
      return { answer: "x", moments: [] };
    });
    await ask("red car on the porch?");
    expect(seen[1]).toMatchObject({ query: "red car", camera: "front_porch" });
  });

  it("stays inside the asker's cameras: log, lookups and prompt", async () => {
    let text = "";
    const { ask, seen } = withLook(async (tools) => {
      text = await tools![0].run({ query: "anything", camera: "kitchen" });
      await tools![0].run({ query: "anything", camera: "all" });
      return { answer: "x", moments: [] };
    });
    await ask("what happened?", ["front_porch"]);
    expect(text).toBe("No camera called kitchen.");
    expect(seen[1]).toMatchObject({ camera: "front_porch" });
    expect(seen[0].system).not.toContain("Kitchen");
  });

  it("is absent without visual search", async () => {
    const { ask, seen } = setup();
    await ask("anything?");
    expect(seen[0].system).not.toContain("find_by_look");
  });
});

describe("find_in_history", () => {
  const log = [moment({ id: "a", start: NOW - 60, who: ["Alex"] })];
  const old = moment({ id: "old", start: NOW - 40 * 86400, who: ["Alex"] });

  it("counts and lists a person's moments from the history, numbered after the log, and names people in the prompt", async () => {
    let text = "";
    const queries: unknown[] = [];
    let system = "";
    const asker: Asker = {
      model: "m",
      async ask(sys, _user, tools) {
        system = sys;
        expect(tools?.map((t) => t.name)).toEqual(["find_in_history"]);
        text = await tools![0].run({ person: "Alex", thing: "", camera: "all", days: 60 });
        expect(await tools![0].run({ person: "", thing: "", camera: "nope", days: 1 })).toBe("No camera called nope.");
        return { answer: "Alex came twice.", moments: [2] };
      },
    };
    const ask = createAsk({
      asker, cameras: cams, days: 7, maxLines: 1500, maxPerHour: 30, timeZone: TZ, now: () => NOW,
      moments: async () => log,
      history: (q) => {
        queries.push(q);
        return { moments: [log[0], old], total: 2, people: ["Alex", "Sam"] };
      },
    });
    const r = await ask("how often was Alex here?");
    expect(system).toContain("people named so far: Alex, Sam");
    expect(queries[1]).toMatchObject({ person: "Alex", label: undefined, cameras: ["front_porch", "kitchen"], after: NOW - 60 * 86400, limit: 20 });
    expect(text.split("\n")[0]).toBe("2 matching moments in the last 60 days:");
    expect(text.split("\n")[1]).toMatch(/^#1 \| .* \| recognised: Alex/); // already in the log
    expect(text.split("\n")[2]).toMatch(/^#2 \| /);
    expect(r.moments.map((m) => m.id)).toEqual(["old"]);
  });
});
