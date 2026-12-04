import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { coverage, maskKey, maskPam, privacyPolygons } from "../src/privacy.js";
import { CameraZones, ZoneStore } from "../src/zones.js";

const z = (id: string, kind: string, points: number[][], over: Record<string, unknown> = {}) => ({ id, kind, name: id, points, ...over });
const WINDOW = [[0.6, 0.1], [0.9, 0.1], [0.9, 0.4], [0.6, 0.4]];

describe("privacy zones", () => {
  it("are a zone kind the editor can save, and are never alert or dwell zones", () => {
    const parsed = CameraZones.parse([
      z("window", "privacy", WINDOW, { alert: true, dwellSeconds: 10 }), // a hand edit: still never an alert zone
      z("clock", "mask", [[0, 0], [0.2, 0], [0.2, 0.1]], { alert: true }),
      z("driveway", "zone", [[0, 0.5], [1, 0.5], [1, 1]], { alert: true, dwellSeconds: 10 }),
    ]);
    expect(parsed.map((x) => x.kind)).toEqual(["privacy", "mask", "zone"]);
    const zs = new ZoneStore(path.join(mkdtempSync(path.join(os.tmpdir(), "porchlight-privacy-")), "zones.json"));
    zs.set("front_porch", parsed);
    expect(zs.alertZones("front_porch")).toEqual(["driveway"]);
    expect(zs.dwell("front_porch")).toEqual({ driveway: 10 });
    expect(CameraZones.safeParse([z("x", "blur", WINDOW)]).success).toBe(false);
  });

  it("give only the privacy polygons to mask", () => {
    const zones = CameraZones.parse([z("window", "privacy", WINDOW), z("clock", "mask", [[0, 0], [0.2, 0], [0.2, 0.1]]), z("steps", "zone", WINDOW)]);
    expect(privacyPolygons(zones)).toEqual([WINDOW]);
    expect(privacyPolygons(zones.filter((x) => x.kind !== "privacy"))).toEqual([]);
  });

  it("key the mask by its polygons (the clip cache name)", () => {
    const a = maskKey([WINDOW as [number, number][]]);
    expect(a).toMatch(/^[0-9a-f]{10}$/);
    expect(maskKey([WINDOW as [number, number][]])).toBe(a);
    expect(maskKey([[[0.6, 0.1], [0.9, 0.1], [0.9, 0.41], [0.6, 0.4]]])).not.toBe(a);
  });

  it("cover the polygon's pixels and one more all round, nothing else", () => {
    const c = coverage(100, 50, [WINDOW as [number, number][]]);
    const at = (x: number, y: number) => c[y * 100 + x];
    for (let y = 5; y < 20; y++) for (let x = 60; x < 90; x++) expect(at(x, y)).toBe(1);
    expect([at(59, 10), at(90, 10), at(70, 4), at(70, 20)]).toEqual([1, 1, 1, 1]); // grown by one
    expect([at(56, 10), at(93, 10), at(70, 2), at(70, 23), at(10, 40)]).toEqual([0, 0, 0, 0, 0]);
  });

  it("make a grey + alpha PAM ffmpeg reads: opaque black inside, clear outside", () => {
    const pam = maskPam(4, 2, [[[0, 0], [0.5, 0], [0.5, 1], [0, 1]]]);
    const head = "P7\nWIDTH 4\nHEIGHT 2\nDEPTH 2\nMAXVAL 255\nTUPLTYPE GRAYSCALE_ALPHA\nENDHDR\n";
    expect(pam.subarray(0, head.length).toString("ascii")).toBe(head);
    const px = [...pam.subarray(head.length)];
    expect(px.length).toBe(16);
    expect(px.filter((_, i) => i % 2 === 0).every((g) => g === 0)).toBe(true); // black everywhere
    expect(px.filter((_, i) => i % 2 === 1)).toEqual([255, 255, 255, 0, 255, 255, 255, 0]); // left half (+1 px) opaque
  });
});
