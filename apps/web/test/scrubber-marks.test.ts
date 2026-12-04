import { describe, expect, it } from "vitest";
import type { Moment } from "../src/api";
import { momentClass } from "../src/components/Scrubber";

function moment(objects: string[], severity = "alert", status?: string): Moment {
  return {
    id: "m", cameraId: "c", cameraName: "C", start: 1, end: 2, severity, reviewed: false, objects, zones: [], title: "m", eventIds: [],
    ...(status ? { verdict: { status, actual: "", description: "" } } : {}),
  } as Moment;
}

describe("scrub strip marks", () => {
  it("carry the kind, and alert or hushed", () => {
    expect(momentClass(moment(["person"]))).toBe("scrubber-moment kind-people alert");
    expect(momentClass(moment(["car"], "detection"))).toBe("scrubber-moment kind-vehicles");
    expect(momentClass(moment(["dog"], "alert", "hushed"))).toBe("scrubber-moment kind-animals hushed");
    expect(momentClass(moment(["umbrella"]))).toBe("scrubber-moment alert");
  });
});
