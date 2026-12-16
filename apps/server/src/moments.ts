// A "moment" is what the UI shows in Moments and opens from a notification: the detector's tracks on one camera,
// grouped while activity continues (source.ts).

import { HEARD_SOUNDS } from "./config.js";

export interface Moment {
  id: string;
  cameraId: string;
  cameraName: string;
  start: number; // epoch seconds
  end: number | null; // null while still happening
  severity: "alert" | "detection";
  reviewed: boolean;
  objects: string[];
  /**
   * Per label, the newest of its tracks that made the moment an alert (source.ts): a detector push names one of these
   * labels (localalerts.ts), ages from that track's start and shows its picture and zones (notifier.ts). `after`: how
   * long nothing of that label had been in view when it started (since the moment's start if it is the first).
   */
  alertBy?: Record<string, { track: string; since: number; zones: string[]; after?: number }>;
  /**
   * Per label, every track that made the moment an alert, oldest first (alertBy names only the newest): the verifier
   * checks each person among them that no verdict covers (verifier.ts `personDue`), so presence never rests on the
   * 5 s fallback for an older person at the door. Server only: app.ts `checked` drops it from every moment it
   * serves (/api/moments, search, /api/v1).
   */
  alertTracks?: Record<string, { track: string; since: number; end: number | null }[]>;
  zones: string[];
  title: string;
  eventIds: string[];
  /** The detection the moment is about (what Claude checks). */
  key?: string;
  /** When that detection was first seen: a push's age counts from it, not from the moment's start (notifier.ts). */
  keyStart?: number;
  /** Delivery check (deliveries.ts), when a package was left or taken. */
  delivery?: { left: boolean; taken: boolean; description: string };
  /** Claude's check, when it has run: verified / hushed / unsure. Absent while pending or if it failed. */
  verdict?: { status: "verified" | "hushed" | "unsure"; actual: string; description: string };
  /** Named people recognised in it (faces.ts), best match first. */
  who?: string[];
  /** Off-site copy of its clip (offsite.ts): parts uploaded, when the last went, until when the bucket keeps them. */
  offsite?: { parts: number; at: number; until: number; done: boolean; failing: boolean };
  // Batch A (2026-12) flags, each set by its own module through app.ts `decorators`; absent = the feature is off or
  // found nothing.
  /** Unusual for this camera at this time of day (unusual.ts): how rare, 0..1, and a short reason. */
  unusual?: { score: number; why: string };
  /** A car recognised by its look (cars.ts): the name an admin gave it, or null for a car it doesn't know. */
  car?: { known: string | null; score: number };
  /** Someone stayed in view this long (loiter.ts). */
  loiter?: { seconds: number };
  /**
   * Passing by on the street, coming to the house or at the door (approach.ts): the person in it who got closest
   * (`left`: they were at the house and then walked off).
   * Absent on cameras without the check, without a person, and on hushed moments (app.ts).
   */
  approach?: { label: "passing" | "coming" | "at_door" | "unknown"; left?: true };
  /** Lines drawn in the zone editor that a track crossed the right way (zone kind "line"). */
  crossed?: string[];
  /** A package left here and what became of it (packages: deliveries.ts). */
  package?: { state: "waiting" | "taken" | "still_there"; since: number; until?: number };
  /** Starred by someone in the house (stars.ts); absent when not. */
  starred?: true;
}

const NOUNS: Record<string, [string, string]> = {
  person: ["Person", "People"],
  dog: ["Dog", "Dogs"],
  cat: ["Cat", "Cats"],
  animal: ["Animal", "Animals"], // birds, horses, sheep, cows, bears (services/detect COCO91)
  car: ["Car", "Cars"],
  package: ["Package", "Packages"],
  smoke_alarm: ["Smoke alarm", "Smoke alarms"],
  co_alarm: ["CO alarm", "CO alarms"],
  glass_break: ["Glass breaking", "Glass breaking"],
  dog_bark: ["Dog barking", "Dogs barking"],
};

/** A person outranks anything else a moment can be pushed for (localalerts.ts, notifier.ts retries). */
export const labelRank = (label: string): number => (label === "person" ? 0 : 1);

/** Smoke and CO alarms heard by a camera's microphone (services/sound): always an alert, pushed to everyone (alarms.ts). */
export const ALARM_LABELS = new Set(["smoke_alarm", "co_alarm"]);
export const isAlarm = (m: Pick<Moment, "objects">): boolean => m.objects.some((o) => ALARM_LABELS.has(o));
/**
 * Glass breaking and dog barking (HEARD_SOUNDS), heard by a camera's microphone (services/sound, YAMNet; camera
 * `sounds`). Glass is always an alert; a bark only when the camera lists dog_bark in its alert or notify labels
 * (source.ts). They push like any other label (notify.labels, each person's rules), never as urgent as an alarm.
 */
/** Everything the sound service hears: alarms and the sounds above. Heard, not seen: no close-up, never sent to Claude. */
export const HEARD_LABELS = new Set<string>([...ALARM_LABELS, ...HEARD_SOUNDS]);
export const isHeard = (m: Pick<Moment, "objects">): boolean => m.objects.some((o) => HEARD_LABELS.has(o));
/** Labels that make a moment an alert on any camera: smoke, CO, glass breaking. */
export const ALWAYS_ALERT = new Set<string>([...ALARM_LABELS, "glass_break"]);

function noun(label: string): string {
  return (NOUNS[label]?.[0] ?? label.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()));
}

/** "Person", "Person and dog", "Person, dog and car"; plus "in <zone>" when it happened in one. */
export function titleFor(objects: string[], zones: string[], zoneNames: Record<string, string> = {}): string {
  const names = [...new Set(objects.map((o) => o.replace(/-verified$/, "")))].map(noun);
  const lower = names.map((n, i) => (i === 0 ? n : n.toLowerCase()));
  const what = lower.length === 0 ? "Motion" : lower.length === 1 ? lower[0] : `${lower.slice(0, -1).join(", ")} and ${lower.at(-1)}`;
  const zone = zones[0] ? zoneNames[zones[0]] ?? zones[0].replace(/_/g, " ") : "";
  return zone ? `${what} in ${zone}` : what;
}

/** The moments a summary chip counted: its label (hushed ones left out, as in summarize), or "hushed" for only those. */
export function countedBy(m: Moment, label: string): boolean {
  return label === "hushed" ? m.verdict?.status === "hushed" : m.verdict?.status !== "hushed" && m.objects.includes(label);
}

/** Counts per object across moments, for the "Since you last looked" strip. Hushed moments are counted
 * separately and left out of the object counts (they're still listed in Moments). */
export function summarize(moments: Moment[]): { total: number; unreviewed: number; hushed: number; objects: Record<string, number> } {
  const objects: Record<string, number> = {};
  let hushed = 0;
  for (const m of moments) {
    if (m.verdict?.status === "hushed") {
      hushed++;
      continue;
    }
    for (const o of m.objects) objects[o] = (objects[o] ?? 0) + 1;
  }
  return { total: moments.length, unreviewed: moments.filter((m) => !m.reviewed).length, hushed, objects };
}
