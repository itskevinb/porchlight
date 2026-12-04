import { describe, expect, it } from "vitest";
import { parseConfig, type CameraConfig } from "../src/config.js";
import { titleFor, type Moment } from "../src/moments.js";
import { createNotifier, type NotifyPayload } from "../src/notifier.js";
import { ANIMAL_LABELS, isAnimalVerdict } from "../src/pets.js";
import type { Verdict } from "../src/verdicts.js";

// Pets and wildlife never push unless a camera lists their label itself (pets.ts).

const NOW = 1_800_000_000;
const cam = (over: Partial<CameraConfig> = {}): CameraConfig =>
  ({ id: "porch", name: "Porch", live: { tile: "p", full: "p" }, indoor: false, describe: true, alerts: { labels: ["person"] }, notify: { labels: ["person", "car"] }, ...over }) as CameraConfig;
const moment = (objects: string[], over: Partial<Moment> = {}): Moment => ({
  id: "m1", cameraId: "porch", cameraName: "Porch", start: NOW - 5, end: null, severity: "alert", reviewed: false,
  objects, zones: [], title: "x", eventIds: ["m1"], ...over,
});
const verdict = (over: Partial<Verdict>): Verdict => ({ status: "verified", checked: "person", actual: "person", description: "", model: "m", at: NOW, ...over });

function notifier() {
  const sent: NotifyPayload[] = [];
  const n = createNotifier({ publicUrl: "https://porchlight.example.com", cooldownSeconds: 0, now: () => NOW, log: () => {}, channels: [async (p) => void sent.push(p)] });
  return { n, sent };
}

describe("pets and wildlife", () => {
  it("a camera's alert labels default to person: a dog, cat or animal is never an alert unless listed", () => {
    const c = parseConfig({ cameras: [{ id: "yard", name: "Yard", live: { tile: "y", full: "y" } }] }).cameras[0];
    expect(c.alerts.labels).toEqual(["person"]);
    for (const l of ANIMAL_LABELS) expect(c.alerts.labels).not.toContain(l);
  });

  it("never pushes a pet from the detector path unless notify.labels lists it", async () => {
    const { n, sent } = notifier();
    for (const l of ANIMAL_LABELS) expect(await n.onDetection(moment([l]), cam({ describe: false }), l)).toBeNull();
    expect(sent).toHaveLength(0);
    expect(await n.onDetection(moment(["dog"]), cam({ describe: false, notify: { labels: ["dog"] } }), "dog")).not.toBeNull();
    expect(sent[0].title).toBe("Porch: Dog");
  });

  it("Claude calling a 'person' real but saying it's a dog (or cat, or another animal) doesn't push", async () => {
    const { n, sent } = notifier();
    for (const actual of ["dog", "cat", "other_animal"]) expect(await n.onVerdict(moment(["person", "dog"]), cam(), verdict({ actual }))).toBeNull();
    expect(sent).toHaveLength(0);
    // a camera that wants dogs gets that one
    expect(await n.onVerdict(moment(["person"]), cam({ notify: { labels: ["person", "dog"] } }), verdict({ actual: "dog" }))).not.toBeNull();
    // and a real person with a dog beside them still pushes
    expect(await n.onVerdict(moment(["person", "dog"]), cam(), verdict({ actual: "person" }))).not.toBeNull();
  });

  it("a Claude check of a dog track (checked dog) never pushes on a camera that doesn't list dogs", async () => {
    const { n, sent } = notifier();
    expect(await n.onVerdict(moment(["dog"]), cam(), verdict({ checked: "dog", actual: "dog" }))).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it("isAnimalVerdict: only animals, and only those the caller doesn't want", () => {
    expect(isAnimalVerdict({ actual: "other_animal" }, ["person"])).toBe(true);
    expect(isAnimalVerdict({ actual: "other_animal" }, ["animal"])).toBe(false);
    expect(isAnimalVerdict({ actual: "object_or_decoration" }, ["person"])).toBe(false);
    expect(isAnimalVerdict(undefined, ["person"])).toBe(false);
  });

  it("titles say Animal for the detector's other animals", () => {
    expect(titleFor(["animal"], [])).toBe("Animal");
    expect(titleFor(["dog", "animal"], [])).toBe("Dog and animal");
  });
});
