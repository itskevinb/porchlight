import { describe as group, expect, it } from "vitest";
import { areaOf, describe, houseTime, KIND_FILTERS, type AuditEvent } from "../src/audit";

const ev = (over: Partial<AuditEvent>): AuditEvent => ({ at: 1_764_255_600, kind: "signin", user: { id: "u1", name: "avery" }, ip: null, ...over });
const names = (id: string) => ({ front_porch: "Front porch" })[id] ?? id;

group("audit log page", () => {
  it("says what happened in words", () => {
    expect(describe(ev({ kind: "watch_live", camera: "front_porch", detail: "live" }), names)).toBe("Watched Front porch live");
    expect(describe(ev({ kind: "watch_live", camera: "front_porch", detail: "snapshots" }), names)).toBe("Saw Front porch's snapshots");
    expect(describe(ev({ kind: "zones", camera: "front_porch" }), names)).toBe("Changed Front porch's zones");
    expect(describe(ev({ kind: "settings", detail: "PUT /api/setup/cameras/garage" }), names)).toBe("Changed cameras");
    expect(describe(ev({ kind: "settings", detail: "POST /api/moments/m1/incorrect" }), names)).toBe("Changed a moment's verdict");
    expect(areaOf("POST /api/something/new")).toBe("a setting");
  });

  it("shows times in the house's time zone, not the phone's", () => {
    // 2025-11-27 15:00 UTC
    expect(houseTime(1_764_255_600, "America/New_York", false)).toEqual({ time: "10:00", day: "Thu 27 Nov" });
    expect(houseTime(1_764_255_600, "America/New_York", true).time).toBe("10:00 AM");
    expect(houseTime(1_764_255_600, "Asia/Tokyo", false)).toEqual({ time: "00:00", day: "Fri 28 Nov" });
    expect(houseTime(1_764_255_600, "Not/AZone", false).time).toMatch(/^\d{2}:\d{2}$/); // unknown zone: the browser's
  });

  it("filters by every kind the server has", () => {
    const all = new Set(KIND_FILTERS.flatMap((k) => k.kinds));
    for (const k of ["signin", "signin_failed", "signout", "watch_live", "watch_recording", "watch_clip", "settings", "zones", "share_created", "share_revoked", "share_viewed"]) expect(all.has(k as never)).toBe(true);
  });
});
