import type { Track } from "./grouping.js";
import type { Zone } from "./zones.js";

// Approach check: is a person passing by on the street, coming to the house, or at the door? The camera doesn't move,
// so how tall someone is in the picture says how far away they are, and growing or shrinking says which way they walk.
// No depth model. It only adds words (the Moment page, Claude's prompt): it never gates an alert, presence, the
// doorbell or a Claude check.
//
// On for a camera with an alert zone that counts people and has a `minSize` (zone editor): that size is how tall a
// person at the house is. Everything below is a share of it, so nothing is fitted to one house, and a small camera move
// changes little (sizes hardly move; zones shifted to the new aim keep their minSize). With more than one such zone (a far
// gate and the porch) the largest minSize counts: the house is the place nearest the camera. Positions are used once, to
// hold back: feet inside any of those zones with a small box (crouching, half hidden, at the gate) is never "passing by".

export type ApproachLabel = "passing" | "coming" | "at_door" | "unknown";

/** [seconds since first seen, feet x, feet y, height], as fractions of the picture (services/detect TrackPath). */
export type PathPoint = [number, number, number, number];

export interface Approach {
  label: ApproachLabel;
  first: number; // heights, fractions of the picture's height: when first seen,
  now: number; // at the latest point,
  tallest: number; // and at most
  house: number; // how tall a person at the house is at least (the zone's minSize)
  seconds: number; // how long the track covers
  open: boolean; // still in view: what comes next can change it
  wasInZone: boolean; // its feet were inside an alert zone for people with a minSize at some point,
  inZone: boolean; // and at the latest one
}

/** A person this share of the house size is near: past the street, not at the house yet. */
export const NEAR = 2 / 3;
/** Grown by this factor = really walking closer: boxes of far people jitter by about a tenth. */
export const GROWN = 1.25;
/** Already this much bigger: not enough to say they are coming, enough not to call them a passer-by while in view. */
export const GROWING = 1.15;
/** A track shorter than this can't say anyone passed by: visitors start small too. */
export const MIN_SECONDS = 2;
/** The same while they are still in view: visitors stayed small for up to 10 s on their way up (recordings replay). */
export const MIN_OPEN_SECONDS = 10;
/** Only someone who never got to this share of the house size passes by on the street. Between it and NEAR (the
 * driveway, the front walk, someone leaving) it can't say: a person from the house at their car was 0.6 of it. */
export const HALFWAY = 0.5;

export interface HouseSize {
  size: number;
  zones: Pick<Zone, "points">[];
}

/** The size a person at the house has on this camera, from its alert zones for people; null = no approach check. */
export function houseSize(zones: Zone[]): HouseSize | null {
  const own = zones.filter((z) => z.kind === "zone" && z.alert && z.minSize > 0 && (!z.labels.length || z.labels.includes("person")));
  return own.length ? { size: Math.max(...own.map((z) => z.minSize)), zones: own } : null;
}

function inside(x: number, y: number, pts: [number, number][]): boolean {
  let hit = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];

const point = (t: number, b: Track["box"]): PathPoint => [t, (b[0] + b[2]) / 2, b[3], b[3] - b[1]];

/** A track's path. Events from before the detector kept one have only the first box and the best one. */
function pathOf(t: Track): { path: PathPoint[]; seconds: number; whole: boolean } {
  if (t.path?.length) return { path: t.path, seconds: t.path.at(-1)![0], whole: true };
  const seconds = Math.max(0, (t.end ?? t.start) - t.start);
  return { path: [point(0, t.startBox ?? t.box), point(seconds, t.box)], seconds, whole: false };
}

/** Where a person track is going, or null for anything else and on cameras without the check. */
export function approachOf(t: Track, house: HouseSize | null): Approach | null {
  if (!house || t.label !== "person" || t.kind) return null;
  const { path, seconds, whole } = pathOf(t);
  const hs = path.map((p) => p[3]);
  // The middle of three, so one bad box decides nothing (a path of one or two points is taken as it is)
  const k = whole ? Math.min(3, Math.ceil(hs.length / 2)) : 1;
  const first = median(hs.slice(0, k));
  const now = median(hs.slice(-k));
  const size = house.size;
  // tallest: what two detections in a row had, for the same reason. Only the detector can tell: neighbours in a thinned
  // path can be many seconds apart, and two freak boxes side by side there are no visit. Without its `held` (a path
  // from before it, or a single detection): neighbours, or the tallest of one or two points.
  const tallest = whole && t.held ? t.held : whole && hs.length > 2 ? Math.max(...hs.slice(1).map((h, i) => Math.min(h, hs[i]))) : Math.max(...hs);
  const lowest = whole && hs.length > 4 ? [...hs].sort((a, b) => a - b)[1] : Math.min(...hs);
  const zoned = path.map(([, x, y]) => house.zones.some((z) => inside(x, y, z.points)));
  const facts = { first, now, tallest, house: size, seconds, open: t.end === null, wasInZone: zoned.includes(true), inZone: zoned.at(-1)! } satisfies Omit<Approach, "label">;
  const is = (label: ApproachLabel): Approach => ({ label, ...facts });

  if (tallest >= size) return is("at_door"); // stays so when they walk off again: they were at the house
  if (now >= NEAR * size && now >= GROWN * lowest) return is("coming");
  if (tallest >= HALFWAY * size || facts.wasInZone) return is("unknown");
  if (seconds < (t.end === null ? MIN_OPEN_SECONDS : MIN_SECONDS)) return is("unknown");
  if (t.end === null && now >= GROWING * lowest) return is("unknown"); // still small but growing: wait and see
  return is("passing");
}

/** Was at the house, and is now smaller than anyone at the house: walked off. Not while their feet are still in a zone:
 * that is someone crouching or half hidden at the door. */
export const hasLeft = (a: Approach): boolean => a.label === "at_door" && a.now < a.house && !a.inZone;

/** How near the house it says they got. An unknown who got halfway or stood in a zone, or who is still in view and so can
 * turn out to be anything, comes before someone passing: the moment then says nothing rather than "passing by". */
function nearness(a: Approach): number {
  if (a.label === "at_door") return hasLeft(a) ? 3 : 4; // someone still at the house before someone who walked off
  if (a.label === "coming") return 2;
  if (a.label === "passing") return 0;
  return a.open || a.wasInZone || a.tallest >= HALFWAY * a.house ? 1 : -1;
}

/** A moment's label: the one of its people who got closest to the house. Null when none was measured. */
export function approachOfAll(tracks: Track[], house: HouseSize | null): Approach | null {
  if (!house) return null;
  const all = tracks.map((t) => approachOf(t, house)).filter((a): a is Approach => !!a);
  return all.sort((a, b) => nearness(b) - nearness(a))[0] ?? null;
}

const pct = (h: number) => `${Math.round(h * 100)}%`;

/** What each label lets Claude say, once the path supports it. */
const SAYS: Record<Exclude<ApproachLabel, "unknown">, string> = {
  passing: 'went by without coming near the house ("walking past on the street")',
  coming: 'are coming up to the house ("walking up to the house")',
  at_door: "are, or were earlier in this visit, at the house",
};

/**
 * The measurement in words for Claude's check (describer.ts), for the description only. Claude is normally asked within
 * a second of the first sighting and not again, and that description can become the push's text when the person reaches
 * the porch (verifier.ts catchUp). Visitors start as small as people on the street, so until the path shows a direction
 * Claude gets only the sizes and is told not to guess one. "Walking past" is offered only for a track that has ended
 * and lasted as long as visitors were ever seen to stay small (a shorter one can be a visitor the tracker lost).
 * `pictured`: how tall they are in the picture Claude gets, which can be another moment than the latest point.
 */
export function approachFacts(a: Approach, pictured: number): string {
  const { label } = a;
  const settled = label !== "passing" || (!a.open && a.seconds >= MIN_OPEN_SECONDS && pictured < HALFWAY * a.house);
  return [
    "A measurement of what is outlined, which may be wrong, for the description only (it says nothing about whether it is real):",
    `it is ${pct(pictured)} of the picture's height here; a person at the house is ${pct(a.house)} or more.`,
    `It was ${pct(a.first)} when first seen and ${pct(a.now)} at the latest look${a.seconds < 1 ? "" : `, ${Math.round(a.seconds)} s later`}.`,
    label !== "unknown" && settled
      ? `If it is a person, this suggests they ${SAYS[label]}. Say so only if the pictures agree; if they don't, go by the pictures.`
      : "Which way it is going is not known yet: describe only what can be seen, and don't say anyone is walking past, coming to the house or leaving.",
  ].join(" ");
}
