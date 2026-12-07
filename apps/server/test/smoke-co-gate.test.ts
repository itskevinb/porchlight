import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// PR 75 secondary review: a smoke / CO detector change must never miss an alarm main caught. eval/smoke_co_replay.py
// --gate replays every alarm case (alone, under house sounds, in rooms, two alarms at once, a beep in each pause)
// through main's frozen detector and this one, fails on any alarm only main caught, on any cell confirmed later than
// main on average, and on more false alarms than its ceiling on held-out house sound; on a pass it records the sha256 of
// the three files and what it measured. This fails when the detector (or the replay, or the frozen copy) changed without a passing gate:
// run the line scripts/test-all.sh runs, then commit eval/smoke_co_gate.json. eval/ is private, so the public tree skips it.
const ROOT = path.join(import.meta.dirname, "../../..");
// slowed CO alarms this detector catches in the gate (of 1,080), a little under the measured count: see the test below
const SLOW_FLOOR = 560; // 568 on 2026-12-07 (07:13 ET, round 4; 05:35 ET round 3)
const sha = (f: string) => createHash("sha256").update(readFileSync(path.join(ROOT, f))).digest("hex");

describe.skipIf(!existsSync(path.join(ROOT, "eval/smoke_co_replay.py")))("smoke / CO replay gate", () => {
  it("the detector in services/sound passed the gate against main's", () => {
    const file = path.join(ROOT, "eval/smoke_co_gate.json");
    expect(existsSync(file), "no eval/smoke_co_gate.json: run eval/smoke_co_replay.py --gate").toBe(true);
    const g = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
    expect({ detector: g.detector, main: g.main, replay: g.replay }).toEqual({
      detector: sha("services/sound/sound_core.py"),
      main: sha("eval/sound_core_main.py"),
      replay: sha("eval/smoke_co_replay.py"),
    });
  });

  it("the passing run was a full one: 30 alarms per cell, every table, false alarms under the ceiling (third review)", () => {
    const g = JSON.parse(readFileSync(path.join(ROOT, "eval/smoke_co_gate.json"), "utf8")) as Record<string, number>;
    expect(g.per_cell).toBeGreaterThanOrEqual(30);
    // main's own catches on the full replay (2026-12-03): a thin or broken run catches far fewer
    expect(g.smoke_main).toBeGreaterThanOrEqual(1200);
    expect(g.co_main).toBeGreaterThanOrEqual(350);
    expect(g.two_main).toBeGreaterThanOrEqual(900);
    for (const [m, n] of [["smoke_main", "smoke_new"], ["co_main", "co_new"], ["two_main", "two_new"]] as const)
      expect(g[n], n).toBeGreaterThanOrEqual(g[m]);
    expect(g.confirmed_new_s).toBeLessThanOrEqual(g.confirmed_main_s);
    // PY-10: CO alarms that slow to a group a minute, heard only once slowed or slowing down (2 cases x 18 cells x 30)
    expect(g.slow_of).toBeGreaterThanOrEqual(1080);
    expect(g.slow_new).toBeGreaterThanOrEqual(g.slow_main);
    // and never far under what this detector measured (PR 86 secondary review: "at least main's 85" let a change lose
    // nearly every slowed catch); lowering it is the owner's call, as for FALSE_CEILING
    expect(g.slow_new).toBeGreaterThanOrEqual(SLOW_FLOOR);
    expect(g.slow_kept_new).toBeGreaterThanOrEqual(g.slow_kept_main);
    expect(g.slow_again_new).toBe(0);
    // PR 86 reviews: end-of-life chirps once a minute, a chirp lost now and then, never more false alarms than main;
    // 3 h over house sound plus 24 h of "5 chirps every minute" with 20% lost (28c1eb1's guard: about 12 there), and
    // 24 h each with the fifth chirp lost 50% and 80% and one chirp lost every burst (223e4f6: about 4 at 80%)
    expect(g.chirp_hours).toBeGreaterThanOrEqual(99);
    // the alarm from those three streams' first two bursts at the detector's start is reported, not gated (README)
    expect(typeof g.chirp_start_new).toBe("number");
    expect(g.chirp_new).toBeLessThanOrEqual(g.chirp_main);
    expect(g.false_hours).toBeGreaterThanOrEqual(18);
    expect(g.false_new).toBeLessThanOrEqual(g.false_ceiling);
    // the ceiling lives in the replay, the record copies it: a record can't carry a looser one than the code has
    const ceiling = /^GATE_N = (\d+); GATE_HOURS = ([\d.]+); FALSE_CEILING = (\d+)$/m.exec(readFileSync(path.join(ROOT, "eval/smoke_co_replay.py"), "utf8"));
    expect(ceiling, "GATE_N / GATE_HOURS / FALSE_CEILING line in eval/smoke_co_replay.py").not.toBeNull();
    expect(Number(ceiling![1])).toBeGreaterThanOrEqual(30);
    expect(g.false_ceiling).toBe(Number(ceiling![3]));
  });
});
