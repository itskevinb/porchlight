import { describe, expect, it } from "vitest";
import { arrows, flip, sideOf } from "../src/lines";

describe("line arrows", () => {
  const a: [number, number] = [0.2, 0.6];
  const b: [number, number] = [0.8, 0.6];

  it("left of a line drawn left to right is the upper side, as the detector sees it", () => {
    expect(sideOf([0.5, 0.4], a, b)).toBe(-1);
    expect(sideOf([0.5, 0.8], a, b)).toBe(1);
    expect(sideOf([0.5, 0.6], a, b)).toBe(0);
  });

  it("a one-way arrow points to the side that counts", () => {
    const [up] = arrows(a, b, "left", 16 / 9);
    expect(sideOf(up.to, a, b)).toBe(-1);
    const [down] = arrows(a, b, "right", 16 / 9);
    expect(sideOf(down.to, a, b)).toBe(1);
    expect(down.from).toEqual([0.5, 0.6]);
    expect(down.to[0]).toBeCloseTo(0.5);
    expect(down.to[1]).toBeCloseTo(0.69);
    for (const p of down.head.slice(1)) expect(sideOf(p, a, b)).toBe(1); // the head stays on its side
  });

  it("both ways draws an arrow to each side; a line with no length draws none", () => {
    expect(arrows(a, b, "both", 1).map((x) => sideOf(x.to, a, b))).toEqual([-1, 1]);
    expect(arrows(a, b, undefined, 1)).toHaveLength(2);
    expect(arrows(a, a, "left", 1)).toEqual([]);
  });

  it("looks square to the line on a wide picture", () => {
    // a diagonal on a 16:9 picture: the arrow, measured in pixels, is perpendicular to the line
    const p: [number, number] = [0.1, 0.1];
    const q: [number, number] = [0.9, 0.9];
    const [r] = arrows(p, q, "right", 16 / 9);
    const lx = (q[0] - p[0]) * 16, ly = (q[1] - p[1]) * 9;
    const ax = (r.to[0] - r.from[0]) * 16, ay = (r.to[1] - r.from[1]) * 9;
    expect(lx * ax + ly * ay).toBeCloseTo(0);
  });

  it("flip swaps one way and leaves both ways alone", () => {
    expect(flip("left")).toBe("right");
    expect(flip("right")).toBe("left");
    expect(flip("both")).toBe("both");
    expect(flip(undefined)).toBe("both");
  });
});
