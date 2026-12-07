import { afterEach, describe, expect, it, vi } from "vitest";
import { clock, dayLabel, groupLabel } from "../src/format";
import { ticks } from "../src/scrub";
import { when } from "../src/shares";
import { stillName } from "../src/snapshot";
import { houseZone, partsAt, setHouseZone, startOfDay, zonedTime } from "../src/zone";

// WEB-19: every time the web app shows is in the house's zone (me.timeZone), whatever zone the phone (or this test
// machine) is in. The zones here are far from each other so a result from the machine's own zone can't pass by luck.

const utc = (...a: [number, number, number, number, number?]) => Date.UTC(a[0], a[1] - 1, a[2], a[3], a[4] ?? 0) / 1000;
const T = utc(2026, 12, 6, 23, 30); // Sun 6 Dec 17:30 in Chicago, Mon 7 Dec 12:30 in Auckland
const NOW = new Date(utc(2026, 12, 7, 10) * 1000); // Mon 7 Dec 04:00 in Chicago, 23:00 in Auckland

afterEach(() => setHouseZone(undefined));

describe("house time (WEB-19)", () => {
  it("clocks, day labels and list headings follow the house, not the device", () => {
    setHouseZone("Pacific/Auckland");
    expect(clock(T, false)).toBe("12:30");
    expect(dayLabel(T, NOW)).toBe("Today");
    expect(groupLabel(T, NOW)).toBe("This afternoon");
    setHouseZone("America/Chicago");
    expect(clock(T, false)).toBe("17:30");
    expect(clock(T, true)).toBe("5:30 PM");
    expect(dayLabel(T, NOW)).toBe("Yesterday"); // "last night" stays under Yesterday when you're away
    expect(dayLabel(utc(2026, 12, 3, 15), NOW)).toBe("Thu 3 Dec");
  });

  it("names snapshots and share expiry in house time", () => {
    setHouseZone("Pacific/Auckland");
    expect(stillName("porch_cam", T + 5)).toBe("porch_cam-2026-12-07-123005.jpg");
    expect(when(utc(2026, 12, 7, 12), NOW)).toBe("tomorrow 01:00");
    setHouseZone("America/Chicago");
    expect(when(utc(2026, 12, 7, 12), NOW)).toBe("today 06:00");
  });

  it("puts scrub-strip ticks on the house's even hours across its DST change", () => {
    setHouseZone("America/Chicago"); // clocks went back at 2:00 on 2026-11-01
    const from = zonedTime(2026, 11, 1, 0);
    expect(from).toBe(utc(2026, 11, 1, 5));
    const t = ticks(from, zonedTime(2026, 11, 1, 12), 7200);
    expect(t.map((x) => partsAt(x).hour)).toEqual([0, 2, 4, 6, 8, 10, 12]);
    expect(ticks(zonedTime(2026, 11, 2, 14, 7), zonedTime(2026, 11, 2, 15, 2), 900).map((x) => clock(x, false))).toEqual(["14:15", "14:30", "14:45", "15:00"]);
  });

  it("finds wall times like the browser does: the first of a repeated hour, a skipped hour an hour later", () => {
    setHouseZone("America/Chicago");
    expect(zonedTime(2026, 11, 1, 1, 30)).toBe(utc(2026, 11, 1, 6, 30)); // 1:30 CDT, before the repeat
    expect(zonedTime(2026, 3, 8, 2, 30)).toBe(utc(2026, 3, 8, 8, 30)); // doesn't exist: 3:30 CDT
    expect(startOfDay(utc(2026, 11, 1, 20))).toBe(utc(2026, 11, 1, 5));
    expect(startOfDay(utc(2026, 11, 1, 20), -1)).toBe(utc(2026, 10, 31, 5));
    expect(zonedTime(2026, 12, 0)).toBe(utc(2026, 11, 30, 6)); // day 0 rolls back like new Date(y, m, 0)
  });

  it("ignores a zone this browser doesn't know, and falls back to the device's", () => {
    setHouseZone("Not/AZone");
    expect(houseZone()).toBeUndefined();
    const d = new Date(T * 1000);
    expect(partsAt(T).hour).toBe(d.getHours());
  });
});

describe("signing in sets the house zone", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("from me.timeZone, for anyone signed in", async () => {
    vi.resetModules();
    const me = { id: "sam", name: "sam", display: "Sam", admin: false, hasPassword: true, passkeys: [], passkeysHere: false, devices: 0, cameras: [], clock: "24", tiles: [], timeZone: "Pacific/Auckland" };
    const answers: Record<string, unknown> = { "/api/auth/site": {}, "/api/auth/me": { user: me } };
    vi.stubGlobal("window", {
      isSecureContext: false,
      addEventListener: () => {},
      removeEventListener: () => {},
      fetch: (input: RequestInfo | URL) =>
        Promise.resolve(new Response(JSON.stringify(answers[String(input).split("?")[0]] ?? {}), { status: 200, headers: { "content-type": "application/json" } })),
    });
    const auth = await import("../src/auth");
    const zone = await import("../src/zone");
    const format = await import("../src/format");
    await auth.loadMe();
    expect(zone.houseZone()).toBe("Pacific/Auckland");
    expect(format.clock(T, false)).toBe("12:30");
    // an admin saves a new zone: Install.tsx waits for the restarted app, then fetches me again, and the open app
    // follows without a reload
    answers["/api/auth/me"] = { user: { ...me, timeZone: "America/Chicago" } };
    const { untilRestarted } = await import("../src/pages/Install");
    const answersSeen = [null, { boot: "old" }, { boot: "new" }];
    const site = await untilRestarted(async () => answersSeen.shift() ?? null, "old", async () => {});
    expect(site).toEqual({ boot: "new" });
    expect(zone.houseZone()).toBe("America/Chicago");
    expect(format.clock(T, false)).toBe("17:30");
    expect(await untilRestarted(async () => ({ boot: "old" }), "old", async () => {}, 3)).toBeNull(); // never came back

    // another tab or device: the zone follows when the app is shown again, at most one /me a minute
    answers["/api/auth/me"] = { user: { ...me, timeZone: "Europe/London" } };
    auth.backInView(Date.now()); // just fetched: too soon
    await new Promise((r) => setTimeout(r, 10));
    expect(zone.houseZone()).toBe("America/Chicago");
    auth.backInView(Date.now() + 61_000);
    await vi.waitFor(() => expect(zone.houseZone()).toBe("Europe/London"));
    // only UTC on the server: no zone, so each phone shows its own (PR 85 secondary review)
    answers["/api/auth/me"] = { user: { ...me, timeZone: null } };
    await auth.loadMe();
    expect(zone.houseZone()).toBeUndefined();
  });
});
