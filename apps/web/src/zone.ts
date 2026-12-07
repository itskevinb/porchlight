// House time (WEB-19): every time the app shows is in the house's time zone, not the phone's, so a push written in
// house time, the moment page and "Today / Yesterday" agree when you're away. The zone comes with the signed-in person
// (`me.timeZone`, from Settings → This install); auth.ts sets it. Until it's known (signed out, an older server) or
// when this browser doesn't know the zone, it falls back to the browser's own.

let house: string | undefined;
const formats = new Map<string, Intl.DateTimeFormat>();

/** Use this zone from now on (undefined: the browser's). An unknown zone is ignored. */
export function setHouseZone(tz: string | null | undefined) {
  house = tz && formatFor(tz) ? tz : undefined;
}

/** The house's zone, when known: for `toLocale*String({ timeZone })` and `Intl.DateTimeFormat`. */
export const houseZone = (): string | undefined => house;

/** `{ timeZone }` to spread into Intl options: empty when the house zone isn't known. */
export const inHouse = (): { timeZone?: string } => (house ? { timeZone: house } : {});

function formatFor(tz: string): Intl.DateTimeFormat | undefined {
  let f = formats.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", weekday: "short",
      });
    } catch {
      return undefined;
    }
    formats.set(tz, f);
  }
  return f;
}

export interface Parts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** The wall clock at epoch second `t` in the house (or `tz`). */
export function partsAt(t: number, tz = house): Parts {
  const d = new Date(t * 1000);
  const f = tz ? formatFor(tz) : undefined;
  if (!f)
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds(), weekday: d.getDay() };
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(d)) p[x.type] = x.value;
  return { year: +p.year, month: +p.month, day: +p.day, hour: +p.hour % 24, minute: +p.minute, second: +p.second, weekday: WEEKDAYS.indexOf(p.weekday) };
}

/** Seconds the zone is ahead of UTC at `t`. */
function offsetAt(t: number, tz: string): number {
  const p = partsAt(t, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 - Math.floor(t);
}

/**
 * Epoch seconds of a wall-clock time in the house (or `tz`). Out-of-range fields roll over like `new Date(y, m, d)`
 * (day 0 = the last of the month before). Like `new Date(y, m, d, h)`: a time that happens twice (autumn) is the first
 * one, a time a DST change skips (spring) lands an hour later.
 */
export function zonedTime(year: number, month: number, day: number, hour = 0, minute = 0, tz = house): number {
  if (!tz || !formatFor(tz)) return new Date(year, month - 1, day, hour, minute).getTime() / 1000;
  const guess = Date.UTC(year, month - 1, day, hour, minute) / 1000; // the wall time read as UTC
  const before = offsetAt(guess - 86_400, tz);
  const after = offsetAt(guess + 86_400, tz);
  const want = new Date(guess * 1000);
  const fits = (t: number) => {
    const p = partsAt(t, tz);
    return p.year === want.getUTCFullYear() && p.month === want.getUTCMonth() + 1 && p.day === want.getUTCDate() && p.hour === want.getUTCHours() && p.minute === want.getUTCMinutes();
  };
  const found = [guess - before, guess - after].filter(fits).sort((a, b) => a - b)[0];
  return found ?? guess - before;
}

/** Midnight (house time) that starts the day `t` is in, `days` days later (negative = earlier). */
export function startOfDay(t: number, days = 0, tz = house): number {
  const p = partsAt(t, tz);
  return zonedTime(p.year, p.month, p.day + days, 0, 0, tz);
}
