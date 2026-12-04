// Per-person alert rules (2026-10-16): for each camera, when to be told; quiet hours; and home/away presence that the
// phone itself reports (iPhone Shortcuts "Arrive/Leave Home", Android MacroDroid geofence) through a personal link.

export type Mode = "always" | "away" | "nobody" | "off";
export const MODES: Mode[] = ["always", "away", "nobody", "off"];

export interface Quiet {
  on: boolean;
  from: string; // "23:00", house time
  to: string; // "07:00"; may wrap past midnight
}

export interface Rules {
  cameras: Record<string, Mode>; // absent camera = "off" (new cameras and new people start quiet; push.ts froze the old default)
  quiet: Quiet;
}

export interface Presence {
  state: "home" | "away";
  at: number; // when the phone last said so
}

export const defaultRules = (): Rules => ({ cameras: {}, quiet: { on: false, from: "23:00", to: "07:00" } });

/** Rules from the earlier "alert me about" list: listed cameras always, the others off. */
export function rulesFromList(list: string[], all: string[]): Rules {
  return { ...defaultRules(), cameras: Object.fromEntries(all.map((c) => [c, list.includes(c) ? "always" : "off"])) };
}

/** "HH:MM" of `t` in the house's time zone, as minutes after midnight. */
export function minutesAt(t: number, timeZone: string): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(t * 1000))
      .map((x) => [x.type, x.value]),
  );
  return Number(p.hour) * 60 + Number(p.minute);
}

const mins = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

export function inQuietHours(q: Quiet, t: number, timeZone: string): boolean {
  if (!q.on) return false;
  const now = minutesAt(t, timeZone);
  const from = mins(q.from);
  const to = mins(q.to);
  if (from === to) return false;
  return from < to ? now >= from && now < to : now >= from || now < to; // wraps midnight
}

/**
 * Should this person be told about an alert on `camera`?
 * Unknown presence counts as "not home" for that person: better a push too many than a missed visitor.
 * "Nobody's home" looks only at people whose phones report presence; if nobody reports, it alerts.
 */
export function shouldAlert(o: {
  rules: Rules;
  camera: string;
  me?: Presence;
  everyone: (Presence | undefined)[];
  t: number;
  timeZone: string;
}): boolean {
  const mode = o.rules.cameras[o.camera] ?? "off";
  if (mode === "off") return false;
  if (inQuietHours(o.rules.quiet, o.t, o.timeZone)) return false;
  if (mode === "away") return o.me?.state !== "home";
  if (mode === "nobody") return !o.everyone.some((p) => p?.state === "home");
  return true;
}
