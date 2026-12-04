import { describe, expect, it } from "vitest";
import { summarize, titleFor } from "../src/moments.js";
import { moment } from "./memory-source.js";

describe("titleFor", () => {
  it("names one object", () => expect(titleFor(["person"], [])).toBe("Person"));
  it("joins several, deduped", () => expect(titleFor(["dog", "person", "dog", "car"], [])).toBe("Dog, person and car"));
  it("adds the friendly zone name", () => expect(titleFor(["dog"], ["back_deck"], { back_deck: "back deck" })).toBe("Dog in back deck"));
  it("falls back to Motion", () => expect(titleFor([], [])).toBe("Motion"));
});

describe("summarize", () => {
  it("counts moments per object and unreviewed", () => {
    const a = moment({ id: "a", cameraId: "a", objects: ["dog", "person"] });
    const b = moment({ id: "b", cameraId: "a", reviewed: true, objects: ["person"] });
    expect(summarize([a, b])).toEqual({ total: 2, unreviewed: 1, hushed: 0, objects: { dog: 1, person: 2 } });
  });
});
