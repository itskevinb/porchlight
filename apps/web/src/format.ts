import type { Moment } from "./api";
import { houseZone, inHouse, partsAt, startOfDay } from "./zone";

// Pure display helpers. Times are epoch seconds (as the server sends them) and shown in the house's time zone
// (zone.ts, WEB-19): the browser's only until the house zone is known.

const pad = (n: number) => String(n).padStart(2, "0");

// 12- or 24-hour clock, the signed-in person's choice (Settings → Display); auth.ts sets it before every re-render.
let twelve = false;
export function setClock12(on: boolean) {
  twelve = on;
  if (typeof document !== "undefined") document.documentElement.classList.toggle("clock12", on); // wider time columns
}

const h12 = (h: number) => h % 12 || 12;
const ampm = (h: number) => (h < 12 ? "AM" : "PM");

/** "14:05" or "2:05 PM" */
export function clock(t: number, is12 = twelve): string {
  const d = partsAt(t);
  return is12 ? `${h12(d.hour)}:${pad(d.minute)} ${ampm(d.hour)}` : `${pad(d.hour)}:${pad(d.minute)}`;
}

/** "14:05:09" or "2:05:09 PM" */
export function clockSec(t: number, is12 = twelve): string {
  const d = partsAt(t);
  const hms = `${is12 ? h12(d.hour) : pad(d.hour)}:${pad(d.minute)}:${pad(d.second)}`;
  return is12 ? `${hms} ${ampm(d.hour)}` : hms;
}

/** Scrub-strip ticks, kept short: "14:00", or "2 PM" on the hour and "2:30" between. */
export function clockTick(t: number, is12 = twelve): string {
  if (!is12) return clock(t, false);
  const d = partsAt(t);
  return d.minute === 0 ? `${h12(d.hour)} ${ampm(d.hour)}` : `${h12(d.hour)}:${pad(d.minute)}`;
}

/** "38 s", "3 min", "1 h 12 min", "2 h", "3 d" */
export function duration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h >= 48) return `${Math.round(h / 24)} d`;
  const rest = m % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

/** "within the hour", "3 h ago", "5 d ago". Sessions note their use at most hourly, so finer would be wrong. */
export function lastUsed(t: number, now = Date.now() / 1000): string {
  return now - t < 3600 ? "within the hour" : `${duration(now - t)} ago`;
}

export const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Mon 12 Oct" (house time). */
export function dateLabel(t: number): string {
  const d = partsAt(t);
  return `${DAYS[d.weekday]} ${d.day} ${MONTHS[d.month - 1]}`;
}

// Today's bounds, kept while `now` stays inside them: working them out costs several Intl calls, and a list of 2000
// moments asks for them once per moment (PR 85 secondary review: 39 ms per 1000 moments without this).
let days: { zone: string | undefined; yesterday: number; today: number; tomorrow: number } | null = null;
function daysAround(n: number) {
  const zone = houseZone();
  if (!days || days.zone !== zone || n < days.today || n >= days.tomorrow)
    days = { zone, yesterday: startOfDay(n, -1), today: startOfDay(n), tomorrow: startOfDay(n, 1) };
  return days;
}

/** "Today", "Yesterday", "Mon 12 Oct" (house days) */
export function dayLabel(t: number, now = new Date()): string {
  const d = daysAround(now.getTime() / 1000);
  if (t >= d.today) return "Today";
  if (t >= d.yesterday) return "Yesterday";
  return dateLabel(t);
}

/** Moments list headings: parts of today, then whole days. */
export function groupLabel(t: number, now = new Date()): string {
  const day = dayLabel(t, now);
  if (day !== "Today") return day;
  const h = partsAt(t).hour;
  return h >= 18 ? "Tonight" : h >= 12 ? "This afternoon" : h >= 5 ? "This morning" : "Overnight";
}

export function groupMoments(moments: Moment[], now = new Date()): { label: string; items: Moment[] }[] {
  const groups: { label: string; items: Moment[] }[] = [];
  for (const m of moments) {
    const label = groupLabel(m.start, now);
    const last = groups.at(-1);
    if (last?.label === label) last.items.push(m);
    else groups.push({ label, items: [m] });
  }
  return groups;
}

const PLURAL: Record<string, string> = { person: "people", package: "packages", glass_break: "glass breaking", dog_bark: "dogs barking" };
const WORD: Record<string, string> = { co_alarm: "CO alarm", glass_break: "glass breaking", dog_bark: "dog barking" };

export function countOf(label: string, n: number): string {
  const word = WORD[label] ?? label.replace(/_/g, " ");
  return n === 1 ? word : PLURAL[label] ?? `${word}s`;
}

export const isHushed = (m: Moment): boolean => m.verdict?.status === "hushed";

const ACTUAL: Record<string, string> = {
  person: "a person",
  dog: "a dog",
  cat: "a cat",
  other_animal: "an animal",
  car: "a car",
  package: "a package",
  object_or_decoration: "an object or decoration",
};

/** "Hushed: looks like an object or decoration" (Claude's reason a moment was demoted). */
/** Which clip a Moment page loaded: a new one once the moment ends (the clip of an ongoing moment fails, WEB-4). */
export const clipKey = (m: Pick<Moment, "id" | "end">) => `${m.id}:${m.end ?? "ongoing"}`;

export function hushNote(m: Moment): string {
  if (m.verdict?.actual === "marked_incorrect") return "Hushed: marked incorrect";
  if (m.verdict?.actual === "looks_like_marked") return "Hushed: looks like one marked incorrect";
  const what = ACTUAL[m.verdict?.actual ?? ""];
  return what ? `Hushed: looks like ${what}` : "Hushed: probably a false alarm";
}

/** Where the person was going (server approach.ts), in plain words; nothing while it can't tell. */
export function approachNote(m: Moment): string | null {
  switch (m.approach?.label) {
    case "passing":
      return "Passing by on the street";
    case "coming":
      return "Coming to the house";
    case "at_door":
      return m.approach.left ? "At the door, then walked away" : "At the door";
    default:
      return null;
  }
}

/**
 * What became of a package (server packages.ts). On the visit that took it: how long it had been there. On the one
 * that left it: picked up when, still there at the evening check, or not seen picked up yet (most are taken in
 * through the door, out of the camera's view, so "not seen" is all it can say).
 */
export function packageNote(m: Moment, is12 = twelve): string | null {
  const p = m.package;
  if (!p) return null;
  if (p.state === "taken") {
    if (p.until === undefined) return "Picked up.";
    const sat = duration(p.until - p.since);
    return m.delivery?.taken ? `It had been there ${sat}, since ${clock(p.since, is12)}.` : `Picked up ${sat} later, at ${clock(p.until, is12)}.`;
  }
  if (p.state === "still_there") return "Still there at the evening check.";
  return "Not seen picked up yet.";
}

/** "Copy kept off-site until Nov 17" (offsite.ts on the server), or how far the copy has got. */
export function offsiteNote(m: Moment): string | null {
  const o = m.offsite;
  if (!o) return null;
  const until = new Date(o.until * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", ...inHouse() });
  if (o.failing && !o.parts) return "Off-site copy: not sent yet, trying again";
  if (o.failing) return `Off-site copy: ${o.parts} ${o.parts === 1 ? "part" : "parts"} sent, the rest trying again`;
  if (!o.done) return `Copying off-site as it happens (${o.parts} ${o.parts === 1 ? "part" : "parts"} so far)`;
  return `Copy kept off-site until ${until}`;
}

/** Tile badge: the most-seen object across a camera's unseen moments, e.g. "2 dogs" or "person". Hushed ones don't count. */
export function badgeFor(moments: Moment[]): string | null {
  const counts = new Map<string, number>();
  for (const m of moments) if (!m.reviewed && !isHushed(m)) for (const o of m.objects) counts.set(o, (counts.get(o) ?? 0) + 1);
  const top = [...counts].sort((a, b) => b[1] - a[1])[0];
  if (!top) return null;
  return top[1] === 1 ? countOf(top[0], 1) : `${top[1]} ${countOf(top[0], top[1])}`;
}

/** Moments page link for one chip: exactly the moments that chip counted. */
export const chipHref = (label: string, since: number): string =>
  `/moments?label=${encodeURIComponent(label)}&since=${Math.floor(since)}`;

export type Kind = "all" | "people" | "animals" | "vehicles" | "packages" | "alarms" | "hushed";
const KINDS: Record<Exclude<Kind, "all" | "hushed">, string[]> = {
  people: ["person", "face"],
  animals: ["dog", "cat", "bird", "horse", "bear", "deer", "animal", "dog_bark"],
  vehicles: ["car", "truck", "motorcycle", "bicycle", "bus", "boat", "license_plate"],
  packages: ["package"],
  alarms: ["smoke_alarm", "co_alarm", "glass_break"], // heard by a camera's microphone (services/sound)
};

/** "all" includes hushed moments (dimmed); the object filters leave them out; "hushed" shows only them. */
export function isKind(m: Moment, kind: Kind): boolean {
  if (kind === "all") return true;
  if (kind === "hushed") return isHushed(m);
  return !isHushed(m) && m.objects.some((o) => KINDS[kind].includes(o));
}

export type MarkKind = Exclude<Kind, "all" | "hushed">;
const MARK_ORDER: MarkKind[] = ["alarms", "people", "packages", "vehicles", "animals"];

/** A moment's mark colour on the scrub strip, most important object first (alarm, person, package, vehicle, animal);
 *  null = none of those. Hushed moments keep their kind. The iPhone app uses the same order and colours
 *  (apps/ios/Porchlight/Core/Timeline.swift). */
export function markKind(m: Moment): MarkKind | null {
  return MARK_ORDER.find((k) => m.objects.some((o) => KINDS[k].includes(o))) ?? null;
}

export type TimelineRow =
  | { kind: "moment"; moment: Moment }
  | { kind: "quiet"; seconds: number }
  | { kind: "day"; label: string };

const QUIET = 30 * 60;

/** Camera page timeline, newest first: moments, with "quiet" gaps of 30 min or more and a heading per earlier day. */
export function timeline(moments: Moment[], now = new Date()): TimelineRow[] {
  const rows: TimelineRow[] = [];
  let newer = now.getTime() / 1000; // start of the next-newer moment (or now)
  let day = "Today";
  for (const m of moments) {
    const label = dayLabel(m.start, now);
    const gap = newer - (m.end ?? newer);
    if (gap >= QUIET) rows.push({ kind: "quiet", seconds: gap });
    if (label !== day) rows.push({ kind: "day", label });
    rows.push({ kind: "moment", moment: m });
    day = label;
    newer = m.start;
  }
  return rows;
}
