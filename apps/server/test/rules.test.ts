import { describe, expect, it } from "vitest";
import { defaultRules, inQuietHours, minutesAt, rulesFromList, shouldAlert, type Rules } from "../src/rules.js";

const TZ = "America/New_York";
const at = (h: number, m = 0) => Date.UTC(2026, 9, 16, h + 4, m) / 1000; // EDT = UTC-4

describe("quiet hours", () => {
  it("reads house time", () => {
    expect(minutesAt(at(23, 30), TZ)).toBe(23 * 60 + 30);
  });
  it("wraps past midnight", () => {
    const q = { on: true, from: "23:00", to: "07:00" };
    expect(inQuietHours(q, at(23, 30), TZ)).toBe(true);
    expect(inQuietHours(q, at(3), TZ)).toBe(true);
    expect(inQuietHours(q, at(7), TZ)).toBe(false);
    expect(inQuietHours(q, at(12), TZ)).toBe(false);
    expect(inQuietHours({ ...q, on: false }, at(3), TZ)).toBe(false);
  });
  it("works within a day too", () => {
    expect(inQuietHours({ on: true, from: "09:00", to: "17:00" }, at(12), TZ)).toBe(true);
    expect(inQuietHours({ on: true, from: "09:00", to: "17:00" }, at(18), TZ)).toBe(false);
  });
});

describe("shouldAlert", () => {
  const rules = (cameras: Rules["cameras"]): Rules => ({ ...defaultRules(), cameras });
  const home = { state: "home" as const, at: 1 };
  const away = { state: "away" as const, at: 1 };
  const base = { camera: "front_porch", t: at(12), timeZone: TZ };
  it("always / off", () => {
    expect(shouldAlert({ ...base, rules: defaultRules(), everyone: [] })).toBe(false); // default: off
    expect(shouldAlert({ ...base, rules: rules({ front_porch: "always" }), everyone: [] })).toBe(true);
    expect(shouldAlert({ ...base, rules: rules({ front_porch: "off" }), everyone: [] })).toBe(false);
  });
  it("when I'm away: my phone decides; no presence set means tell me", () => {
    const r = rules({ front_porch: "away" });
    expect(shouldAlert({ ...base, rules: r, me: home, everyone: [home] })).toBe(false);
    expect(shouldAlert({ ...base, rules: r, me: away, everyone: [away, home] })).toBe(true);
    expect(shouldAlert({ ...base, rules: r, everyone: [] })).toBe(true);
  });
  it("when nobody's home: anyone home holds it back; people without presence don't count", () => {
    const r = rules({ front_porch: "nobody" });
    expect(shouldAlert({ ...base, rules: r, me: away, everyone: [away, home] })).toBe(false);
    expect(shouldAlert({ ...base, rules: r, me: away, everyone: [away, away, undefined] })).toBe(true);
  });
  it("quiet hours beat every mode", () => {
    const r: Rules = { cameras: {}, quiet: { on: true, from: "23:00", to: "07:00" } };
    expect(shouldAlert({ ...base, t: at(2), rules: r, everyone: [] })).toBe(false);
  });
  it("old camera lists become rules", () => {
    expect(rulesFromList(["front_porch"], ["back_yard", "front_porch"]).cameras).toEqual({ back_yard: "off", front_porch: "always" });
  });
});
