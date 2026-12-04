import { describe, expect, it } from "vitest";
import { tileKind } from "../src/tiles";

describe("Now page tiles", () => {
  it("keeps a fixed choice whatever the network", () => {
    expect(tileKind("live", { type: "cellular" }, false)).toBe("live");
    expect(tileKind("snapshots", { type: "wifi" }, true)).toBe("snapshots");
  });
  it("Auto trusts the browser's network type where it has one", () => {
    expect(tileKind("auto", { type: "cellular" }, true)).toBe("snapshots");
    expect(tileKind("auto", { type: "wifi" }, false)).toBe("live"); // Wi-Fi away from home still counts as Wi-Fi
    expect(tileKind("auto", { type: "wifi", saveData: true }, true)).toBe("snapshots");
  });
  it("Auto on iPhone (no network type) goes by the home check, and waits for it", () => {
    expect(tileKind("auto", undefined, null)).toBeNull();
    expect(tileKind("auto", undefined, true)).toBe("live");
    expect(tileKind("auto", undefined, false)).toBe("snapshots");
    expect(tileKind("auto", { type: "unknown" }, true)).toBe("live");
  });
});

import { moveTo, orderTiles } from "../src/tiles";
describe("camera order", () => {
  const cams = ["back_yard", "front_porch", "kitchen", "music_room"].map((id) => ({ id }));
  it("puts placed cameras first and new ones after, in the install's order", () => {
    expect(orderTiles(cams, []).map((c) => c.id)).toEqual(["back_yard", "front_porch", "kitchen", "music_room"]);
    expect(orderTiles(cams, ["kitchen", "back_yard"]).map((c) => c.id)).toEqual(["kitchen", "back_yard", "front_porch", "music_room"]);
    expect(orderTiles(cams, ["gone", "music_room"]).map((c) => c.id)).toEqual(["music_room", "back_yard", "front_porch", "kitchen"]);
  });
  it("moves one item", () => {
    expect(moveTo([1, 2, 3, 4], 0, 2)).toEqual([2, 3, 1, 4]);
    expect(moveTo([1, 2, 3, 4], 3, 0)).toEqual([4, 1, 2, 3]);
    expect(moveTo([1, 2, 3], 1, 5)).toEqual([1, 2, 3]);
  });
});
