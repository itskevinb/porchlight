import { describe, expect, it } from "vitest";
import { CHUNK, estimateFps, followerMove, heldCenter, loadRange, mediaTime, mergeSpans, snapToRecorded, syncAction, tickStep, ticks, wallTime } from "../src/scrub";

const at = (h: number, m = 0) => new Date(2026, 9, 16, h, m).getTime() / 1000;

describe("tickStep", () => {
  it("keeps labels apart on a phone-width strip", () => {
    // 15 min over 360 px = 2.5 s/px: 2 min = 48 px (too tight), 5 min = 120 px
    expect(tickStep(15 * 60, 360)).toBe(300);
    expect(tickStep(3600, 360)).toBe(900); // 10 s/px: 10 min = 60 px, 15 min = 90 px
    expect(tickStep(24 * 3600, 360)).toBe(21600);
    expect(tickStep(24 * 3600, 1200)).toBe(7200);
  });
});

describe("ticks", () => {
  it("lands on round local times", () => {
    expect(ticks(at(14, 7), at(15, 2), 900)).toEqual([at(14, 15), at(14, 30), at(14, 45), at(15)]);
    expect(ticks(at(5, 30), at(13), 7200)).toEqual([at(6), at(8), at(10), at(12)]);
  });

  it("stays on the clock's even hours across a DST change (WEB-31)", () => {
    const tz = process.env.TZ;
    process.env.TZ = "America/New_York"; // the house: clocks went back at 2:00 on 2026-11-01
    try {
      const t = ticks(new Date(2026, 10, 1, 0).getTime() / 1000, new Date(2026, 10, 1, 12).getTime() / 1000, 7200);
      expect(t.map((x) => new Date(x * 1000).getHours())).toEqual([0, 2, 4, 6, 8, 10, 12]);
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });
});

describe("snapToRecorded", () => {
  const spans = [
    { start: at(10), end: at(10, 5) },
    { start: at(12), end: at(12, 1) },
  ];
  it("plays a recorded time as is", () => expect(snapToRecorded(at(10, 2), spans)).toBe(at(10, 2)));
  it("jumps a gap forward to the next recording", () => expect(snapToRecorded(at(11), spans)).toBe(at(12)));
  it("before everything: the first recording", () => expect(snapToRecorded(at(9), spans)).toBe(at(10)));
  it("after everything: just before the end of the last", () => expect(snapToRecorded(at(13), spans)).toBe(at(12, 1) - 10));
  it("nothing recorded: null", () => expect(snapToRecorded(at(13), [])).toBeNull());
});

describe("loadRange", () => {
  it("always covers 12 h either side of the playhead", () => {
    for (const c of [at(0), at(5, 59), at(11, 59), at(12), at(23, 30)]) {
      const r = loadRange(c);
      expect(r.after).toBeLessThanOrEqual(c - CHUNK);
      expect(r.before).toBeGreaterThanOrEqual(c + CHUNK);
    }
  });
});

describe("playlist runs", () => {
  const runs = [
    { at: 0, t: 1000, dur: 20 },
    { at: 20, t: 5000, dur: 15 },
  ];
  it("shows the real time after a skipped gap", () => {
    expect(wallTime(runs, 5)).toBe(1005);
    expect(wallTime(runs, 25)).toBe(5005); // not 1025
  });
  it("finds playlist seconds for a time, jumping a gap forward, null outside", () => {
    expect(mediaTime(runs, 1005)).toBe(5);
    expect(mediaTime(runs, 3000)).toBe(20);
    expect(mediaTime(runs, 5005)).toBe(25);
    expect(mediaTime(runs, 999)).toBeNull();
    expect(mediaTime(runs, 5014)).toBeNull(); // too close to the end to bother: reload around it
  });
});

describe("together view helpers", () => {
  it("merges recorded stretches of several cameras", () => {
    expect(mergeSpans([{ start: 50, end: 60 }, { start: 0, end: 10 }, { start: 5, end: 20 }, { start: 20, end: 30 }])).toEqual([
      { start: 0, end: 30 },
      { start: 50, end: 60 },
    ]);
  });
  it("estimates frames per second from shown frames, ignoring stalls", () => {
    const t = [0, 0.0667, 0.1333, 0.2, 0.2667, 2.5, 2.5667, 2.6333];
    expect(estimateFps(t)).toBe(15);
    expect(estimateFps([0, 0.04])).toBeNull();
  });
  it("jumps a follower that's far off, nudges small drift, leaves close ones", () => {
    expect(syncAction(100, 99)).toEqual({ kind: "jump" });
    expect(syncAction(100, 99.8)).toEqual({ kind: "rate", rate: 1.08 });
    expect(syncAction(100, 100.2)).toEqual({ kind: "rate", rate: 0.92 });
    expect(syncAction(100, 100.03)).toEqual({ kind: "ok" });
  });
});

describe("followerMove", () => {
  const base = { leader: 100, follower: 100, leaderPaused: false, leaderBusy: false, followerBusy: false, sinceJumpMs: 10_000 };
  it("plays along when close", () => expect(followerMove(base)).toEqual({ play: true, seek: false, rate: 1 }));
  it("jumps when far off", () => expect(followerMove({ ...base, follower: 98 })).toEqual({ play: true, seek: true, rate: 1 }));
  it("waits for a leader that is loading instead of playing on", () => {
    // the 10-18 recording: the large one stuck for seconds after a seek while the tiles played on and were yanked back
    expect(followerMove({ ...base, leaderBusy: true, follower: 100.2 })).toEqual({ play: false, seek: false, rate: 1 });
    expect(followerMove({ ...base, leaderBusy: true, follower: 1900 })).toEqual({ play: false, seek: true, rate: 1 });
  });
  it("doesn't restart a seek that is still loading", () => expect(followerMove({ ...base, follower: 90, followerBusy: true }).seek).toBe(false));
  it("jumps at most every 2 s while playing", () => {
    expect(followerMove({ ...base, follower: 98, sinceJumpMs: 600 }).seek).toBe(false);
    expect(followerMove({ ...base, follower: 98, sinceJumpMs: 2100 }).seek).toBe(true);
  });
  it("follows a paused leader to the frame", () => {
    expect(followerMove({ ...base, leaderPaused: true, follower: 100.1 })).toEqual({ play: false, seek: true, rate: 1 });
    expect(followerMove({ ...base, leaderPaused: true, follower: 100.01 }).seek).toBe(false);
  });
});

describe("heldCenter", () => {
  const p = { t: 5000, sinceMs: 1000 };
  it("holds the picked time while the player still reports the old one", () => expect(heldCenter(p, 3000, 2000)).toBe(5000));
  it("lets go once the player gets there", () => expect(heldCenter(p, 5001.5, 2000)).toBeNull());
  it("lets go after 8 s if the seek never lands", () => expect(heldCenter(p, 3000, 9100)).toBeNull());
  it("nothing pending: follow the player", () => expect(heldCenter(null, 3000, 2000)).toBeNull());
});
