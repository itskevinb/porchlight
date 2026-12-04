import { beforeAll, describe, expect, it, vi } from "vitest";
import { hoursLabel, shareNote, shareState, when } from "../src/shares";

describe("shared links", () => {
  const now = new Date(2026, 11, 3, 12, 0); // Thu 3 Dec 2026, local noon
  const t = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime() / 1000;

  it("tells active, expired and turned off apart", () => {
    const n = now.getTime() / 1000;
    expect(shareState({ revoked: null, expires: n + 1 }, n)).toBe("active");
    expect(shareState({ revoked: null, expires: n }, n)).toBe("expired");
    expect(shareState({ revoked: n - 10, expires: n + 100 }, n)).toBe("revoked");
  });

  it("says when in words, future first", () => {
    expect(when(t(3, 14, 30), now)).toBe("today 14:30");
    expect(when(t(4, 9), now)).toBe("tomorrow 09:00");
    expect(when(t(2, 18), now)).toBe("yesterday 18:00");
    expect(when(t(10, 8), now)).toBe("Thu 10 Dec 08:00");
    expect(shareNote({ revoked: null, expires: t(4, 12) }, now)).toBe("Works until tomorrow 12:00");
    expect(shareNote({ revoked: null, expires: t(2, 12) }, now)).toBe("Expired yesterday 12:00");
    expect(shareNote({ revoked: t(3, 11), expires: t(4, 12) }, now)).toBe("Turned off today 11:00");
  });

  it("labels the durations", () => {
    expect([1, 6, 24, 72, 168].map(hoursLabel)).toEqual(["1 h", "6 h", "1 day", "3 days", "1 week"]);
  });
});

describe("route", () => {
  let parse: typeof import("../src/router").parse;
  beforeAll(async () => {
    vi.stubGlobal("window", { addEventListener: () => {} });
    ({ parse } = await import("../src/router"));
  });
  it("Settings → Shared links", () => {
    expect(parse("/settings/shares")).toEqual({ page: "shares" });
    expect(parse("/settings/shares/x")).toEqual({ page: "missing" });
  });
});
