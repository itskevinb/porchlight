import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ZoneStore } from "../src/zones.js";

const zone = (id: string, y = 0.5) => ({ id, kind: "zone", name: id, points: [[0.1, y], [0.9, y], [0.9, 1]] });

describe("ZoneStore", () => {
  // FEAT-8: a camera whose zones failed the schema was dropped silently, then erased by the next save of any camera
  it("logs a camera whose zones don't parse and keeps its entry when another camera is saved", () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "porchlight-zones-")), "zones.json");
    const porch = [zone("driveway"), { ...zone("steps"), points: [[0.1, 0.5], [0.9, 0.5], [0.9, 1.0001]] }]; // hand edit, a point just off the frame
    writeFileSync(file, JSON.stringify({ cameras: { front_porch: porch, back_yard: [zone("deck")] } }));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const zs = new ZoneStore(file);
    expect(err.mock.calls.join(" ")).toMatch(/front_porch/);
    err.mockRestore();
    expect(zs.get("front_porch")).toEqual([]);
    expect(zs.get("back_yard").map((z) => z.id)).toEqual(["deck"]);

    zs.set("back_yard", []);
    const saved = JSON.parse(readFileSync(file, "utf8")).cameras;
    expect(saved.front_porch).toEqual(porch);
    expect(saved.back_yard).toEqual([]);

    zs.set("front_porch", []); // set in the app: that replaces the raw entry
    expect(JSON.parse(readFileSync(file, "utf8")).cameras.front_porch).toEqual([]);
  });
});
