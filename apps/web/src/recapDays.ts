import type { Recap } from "./api";

// Days for the recap page (pages/Recap.tsx): YYYY-MM-DD in the house's time zone, walked as calendar days.

export const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The day `n` calendar days from `day` (YYYY-MM-DD). */
export function shiftDay(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Today in the house's time zone. */
export function todayIn(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** "Today", "Yesterday", or "Wednesday, Nov 25". */
export function dayHeading(day: string, today: string): string {
  if (day === today) return "Today";
  if (day === shiftDay(today, -1)) return "Yesterday";
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });
}

/** The chips under the line: what was counted, hushed apart. */
export function recapChips(c: Recap["counts"]): { label: string; n: number; quiet?: boolean }[] {
  const all = [
    { label: c.alarms === 1 ? "alarm" : "alarms", n: c.alarms },
    { label: c.people === 1 ? "person" : "people", n: c.people },
    { label: c.deliveries === 1 ? "delivery" : "deliveries", n: c.deliveries },
    { label: c.pickups === 1 ? "pickup" : "pickups", n: c.pickups },
    { label: c.cars === 1 ? "car" : "cars", n: c.cars },
    { label: c.animals === 1 ? "animal" : "animals", n: c.animals },
    { label: "unusual", n: c.unusual },
    { label: "indoors", n: c.indoor },
    { label: "hushed", n: c.hushed, quiet: true },
  ];
  return all.filter((x) => x.n > 0);
}
