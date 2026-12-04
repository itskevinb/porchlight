import { describe, expect, it } from "vitest";
import { barCorrection } from "../src/viewport";

// Numbers from a real iPhone (iOS 27.2, 440x956 screen), 2026-10-17.
describe("barCorrection", () => {
  it("drops a bar that floats above the bottom edge (window 62 short)", () => {
    expect(barCorrection(0, 894, 956)).toBe(62);
  });
  it("lifts a bar that went below the edge after iOS resized the window (bar ended at 980 with 62)", () => {
    expect(barCorrection(62, 980, 956)).toBe(38);
  });
  it("leaves a bar that's already at the edge alone, and never goes negative or absurd", () => {
    expect(barCorrection(62, 956, 956)).toBe(62);
    expect(barCorrection(0, 1000, 956)).toBe(0);
    expect(barCorrection(0, 500, 956)).toBe(120);
  });
});
