import { beforeAll, describe, expect, it, vi } from "vitest";
import { dayHeading, recapChips, shiftDay, todayIn } from "../src/recapDays";

let parse: typeof import("../src/router").parse;
beforeAll(async () => {
  vi.stubGlobal("window", { addEventListener: () => {} });
  ({ parse } = await import("../src/router"));
});

describe("recap page", () => {
  it("walks calendar days, across months, years and clock changes", () => {
    expect(shiftDay("2026-11-27", -1)).toBe("2026-11-26");
    expect(shiftDay("2026-11-30", 1)).toBe("2026-12-01");
    expect(shiftDay("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftDay("2026-11-02", -1)).toBe("2026-11-01"); // the 25-hour day
  });

  it("names today and yesterday in the house's time zone", () => {
    const late = new Date(Date.UTC(2026, 10, 28, 3)); // 22:00 on the 27th in New York, already the 28th in UTC
    expect(todayIn("America/New_York", late)).toBe("2026-11-27");
    expect(todayIn("UTC", late)).toBe("2026-11-28");
    expect(dayHeading("2026-11-27", "2026-11-27")).toBe("Today");
    expect(dayHeading("2026-11-26", "2026-11-27")).toBe("Yesterday");
    expect(dayHeading("2026-11-25", "2026-11-27")).toMatch(/Wednesday/);
  });

  it("chips: only what happened, hushed last and apart", () => {
    const c = { moments: 9, people: 1, deliveries: 2, pickups: 0, cars: 0, animals: 0, unusual: 0, hushed: 3, alarms: 0, indoor: 3 };
    expect(recapChips(c)).toEqual([
      { label: "person", n: 1 },
      { label: "deliveries", n: 2 },
      { label: "indoors", n: 3 },
      { label: "hushed", n: 3, quiet: true },
    ]);
  });

  it("has its own route", () => {
    expect(parse("/recap")).toEqual({ page: "recap" });
    expect(parse("/recap/x")).toEqual({ page: "missing" });
  });
});
