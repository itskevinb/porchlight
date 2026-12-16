import { describe, expect, it } from "vitest";
import type { Moment } from "../src/api";
import { approachNote, clock, clockSec, clockTick, badgeFor, chipHref, countOf, dayLabel, duration, groupLabel, groupMoments, hushNote, isHushed, isKind, markKind, offsiteNote, packageNote, timeline } from "../src/format";

describe("approachNote", () => {
  const m = (approach?: Moment["approach"]) => approachNote({ approach } as Moment);
  it("says in plain words where the person was going, and nothing when it can't tell", () => {
    expect(m({ label: "passing" })).toBe("Passing by on the street");
    expect(m({ label: "coming" })).toBe("Coming to the house");
    expect(m({ label: "at_door" })).toBe("At the door");
    expect(m({ label: "at_door", left: true })).toBe("At the door, then walked away");
    expect(m({ label: "unknown" })).toBeNull();
    expect(m()).toBeNull();
  });
});

describe("packageNote", () => {
  const at15 = (h: number, m = 0) => new Date(2026, 9, 15, h, m).getTime() / 1000;
  const base: Moment = { id: "left", cameraId: "front_porch", cameraName: "Front porch", start: at15(13), end: at15(13, 1), severity: "alert", reviewed: false, objects: ["package", "person"], zones: [], title: "Package delivered", eventIds: [] };
  const left: Moment = { ...base, delivery: { left: true, taken: false, description: "A box." } };
  const took: Moment = { ...base, id: "took", delivery: { left: false, taken: true, description: "Gone." } };
  it("says what became of a package, on the visit that left it and the one that took it", () => {
    expect(packageNote(left)).toBeNull();
    expect(packageNote({ ...left, package: { state: "waiting", since: at15(13) } })).toBe("Not seen picked up yet.");
    expect(packageNote({ ...left, package: { state: "still_there", since: at15(13) } })).toBe("Still there at the evening check.");
    expect(packageNote({ ...left, package: { state: "taken", since: at15(13), until: at15(16, 30) } }, false)).toBe("Picked up 3 h 30 min later, at 16:30.");
    expect(packageNote({ ...took, package: { state: "taken", since: at15(13), until: at15(16) } }, true)).toBe("It had been there 3 h, since 1:00 PM.");
  });
});

// All times are built in local time so the tests pass in any TZ.
const at = (d: number, h: number, m = 0, s = 0) => new Date(2026, 9, d, h, m, s).getTime() / 1000;
const NOW = new Date(2026, 9, 15, 22, 0); // Thu 15 Oct 2026, 22:00

function moment(id: string, start: number, end: number | null, objects: string[] = ["person"], reviewed = false): Moment {
  return { id, cameraId: "back_yard", cameraName: "Back yard", start, end, severity: "alert", reviewed, objects, zones: [], title: id, eventIds: [] };
}

describe("duration", () => {
  it("reads like the mockups", () => {
    expect(duration(38)).toBe("38 s");
    expect(duration(180)).toBe("3 min");
    expect(duration(72 * 60)).toBe("1 h 12 min");
    expect(duration(2 * 3600)).toBe("2 h");
    expect(duration(3 * 86400)).toBe("3 d");
    expect(duration(-5)).toBe("0 s");
  });
});

describe("day and group labels", () => {
  it("names today's parts and earlier days", () => {
    expect(groupLabel(at(15, 21, 41), NOW)).toBe("Tonight");
    expect(groupLabel(at(15, 14, 41), NOW)).toBe("This afternoon");
    expect(groupLabel(at(15, 8), NOW)).toBe("This morning");
    expect(groupLabel(at(15, 2), NOW)).toBe("Overnight");
    expect(groupLabel(at(14, 23), NOW)).toBe("Yesterday");
    expect(dayLabel(at(12, 9), NOW)).toBe("Mon 12 Oct");
  });

  it("groups consecutive moments under one heading", () => {
    const g = groupMoments([moment("a", at(15, 21), at(15, 21, 1)), moment("b", at(15, 19), at(15, 19, 1)), moment("c", at(15, 13), at(15, 13, 1))], NOW);
    expect(g.map((x) => [x.label, x.items.map((m) => m.id)])).toEqual([
      ["Tonight", ["a", "b"]],
      ["This afternoon", ["c"]],
    ]);
  });
});

describe("counts and badges", () => {
  it("pluralises", () => {
    expect(countOf("person", 1)).toBe("person");
    expect(countOf("person", 2)).toBe("people");
    expect(countOf("dog", 4)).toBe("dogs");
  });

  it("badges the most-seen object among unseen moments only", () => {
    const ms = [moment("a", 1, 2, ["dog"]), moment("b", 3, 4, ["dog", "person"]), moment("c", 5, 6, ["person"], true)];
    expect(badgeFor(ms)).toBe("2 dogs");
    expect(badgeFor([moment("a", 1, 2, ["package"])])).toBe("package");
    expect(badgeFor([moment("a", 1, 2, ["dog"], true)])).toBeNull();
  });

  it("filters by kind", () => {
    expect(isKind(moment("a", 1, 2, ["dog"]), "animals")).toBe(true);
    expect(isKind(moment("a", 1, 2, ["dog"]), "people")).toBe(false);
    expect(isKind(moment("a", 1, 2, []), "all")).toBe(true);
  });

  it("colours a timeline mark by its most important kind (same order as the iPhone app)", () => {
    expect(markKind(moment("a", 1, 2, ["person"]))).toBe("people");
    expect(markKind(moment("a", 1, 2, ["car", "person"]))).toBe("people");
    expect(markKind(moment("a", 1, 2, ["car", "package"]))).toBe("packages");
    expect(markKind(moment("a", 1, 2, ["dog", "truck"]))).toBe("vehicles");
    expect(markKind(moment("a", 1, 2, ["cat"]))).toBe("animals");
    expect(markKind(moment("a", 1, 2, ["person", "smoke_alarm"]))).toBe("alarms");
    expect(markKind(moment("a", 1, 2, ["umbrella"]))).toBeNull();
    expect(markKind(moment("a", 1, 2, ["glass_break"]))).toBe("alarms"); // heard: an alert like the alarms
    expect(markKind(moment("a", 1, 2, ["dog_bark"]))).toBe("animals");
    expect([countOf("glass_break", 1), countOf("dog_bark", 1), countOf("dog_bark", 3)]).toEqual(["glass breaking", "dog barking", "dogs barking"]);
    for (const k of ["people", "vehicles", "animals", "packages", "alarms"] as const) {
      const m = moment("a", 1, 2, [{ people: "person", vehicles: "car", animals: "dog", packages: "package", alarms: "co_alarm" }[k]]);
      expect(isKind(m, k), k).toBe(true);
      expect(markKind(m)).toBe(k);
    }
  });
});

describe("timeline", () => {
  it("adds quiet gaps of 30 min or more and day headings", () => {
    const rows = timeline(
      [
        moment("a", at(15, 21, 41), at(15, 21, 42)), // 18 min before now: no gap row
        moment("b", at(15, 21, 12), at(15, 21, 13)), // 28 min gap: no row
        moment("c", at(15, 18, 47), at(15, 18, 50)), // 2 h 22 min gap
        moment("d", at(14, 23, 0), at(14, 23, 5)), // yesterday
      ],
      NOW,
    );
    expect(rows.map((r) => (r.kind === "moment" ? r.moment.id : r.kind === "quiet" ? `quiet ${duration(r.seconds)}` : `day ${r.label}`))).toEqual([
      "a",
      "b",
      "quiet 2 h 22 min",
      "c",
      "quiet 19 h 42 min",
      "day Yesterday",
      "d",
    ]);
  });

  it("treats a moment still happening as reaching now", () => {
    const rows = timeline([moment("a", at(15, 20), null)], NOW);
    expect(rows.map((r) => r.kind)).toEqual(["moment"]);
  });
});

describe("hushed moments (Claude's second-stage check)", () => {
  const hushed = { ...moment("h", at(15, 18), at(15, 18, 1), ["person"]), verdict: { status: "hushed" as const, actual: "object_or_decoration", description: "A covered grill." } };
  const real = { ...moment("r", at(15, 19), at(15, 19, 1), ["person"]), verdict: { status: "verified" as const, actual: "person", description: "A person." } };

  it("stays in All, leaves the object filters, and has its own filter", () => {
    expect(isKind(hushed, "all")).toBe(true);
    expect(isKind(hushed, "people")).toBe(false);
    expect(isKind(hushed, "hushed")).toBe(true);
    expect(isKind(real, "people")).toBe(true);
    expect(isKind(real, "hushed")).toBe(false);
  });

  it("doesn't count toward tile badges", () => {
    expect(badgeFor([hushed])).toBeNull();
    expect(badgeFor([hushed, real])).toBe("person");
  });

  it("explains itself", () => {
    expect(isHushed(hushed)).toBe(true);
    expect(hushNote(hushed)).toBe("Hushed: looks like an object or decoration");
    expect(hushNote({ ...hushed, verdict: { ...hushed.verdict, actual: "unknown_thing" } })).toBe("Hushed: probably a false alarm");
  });
});

describe("chipHref", () => {
  it("links to the Moments page with label and whole-second since", () => {
    expect(chipHref("other_animal", 1760000000.7)).toBe("/moments?label=other_animal&since=1760000000");
  });
});

describe("12- and 24-hour clock", () => {
  const at = (h: number, m: number, sec = 0) => new Date(2026, 9, 17, h, m, sec).getTime() / 1000;
  it("24-hour by default", () => {
    expect(clock(at(14, 5))).toBe("14:05");
    expect(clockSec(at(9, 5, 7))).toBe("09:05:07");
    expect(clockTick(at(14, 0))).toBe("14:00");
  });
  it("12-hour with AM/PM, midnight and noon as 12", () => {
    expect(clock(at(14, 5), true)).toBe("2:05 PM");
    expect(clock(at(0, 30), true)).toBe("12:30 AM");
    expect(clock(at(12, 0), true)).toBe("12:00 PM");
    expect(clockSec(at(9, 5, 7), true)).toBe("9:05:07 AM");
    expect(clockTick(at(14, 0), true)).toBe("2 PM");
    expect(clockTick(at(14, 30), true)).toBe("2:30");
  });
});

describe("offsiteNote", () => {
  const m = moment("a", at(15, 21), at(15, 21, 1));
  const until = new Date(2026, 10, 14, 12).getTime() / 1000;
  const day = new Date(until * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  it("says how far the off-site copy has got", () => {
    expect(offsiteNote(m)).toBeNull();
    expect(offsiteNote({ ...m, offsite: { parts: 1, at: 0, until, done: true, failing: false } })).toBe(`Copy kept off-site until ${day}`);
    expect(offsiteNote({ ...m, offsite: { parts: 2, at: 0, until, done: false, failing: false } })).toBe("Copying off-site as it happens (2 parts so far)");
    expect(offsiteNote({ ...m, offsite: { parts: 0, at: 0, until, done: false, failing: true } })).toBe("Off-site copy: not sent yet, trying again");
    expect(offsiteNote({ ...m, offsite: { parts: 1, at: 0, until, done: false, failing: true } })).toBe("Off-site copy: 1 part sent, the rest trying again");
  });
});

import { lastUsed } from "../src/format";
describe("signed-in devices", () => {
  it("says when a device was last used", () => {
    expect(lastUsed(1000, 1000 + 1800)).toBe("within the hour");
    expect(lastUsed(1000, 1000 + 3 * 3600)).toBe("3 h ago");
    expect(lastUsed(1000, 1000 + 5 * 86400)).toBe("5 d ago");
  });
});
