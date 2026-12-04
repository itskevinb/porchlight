// Replay of "unusual for this time" over a copy of history.db, read-only:
//   node dist/unusual-replay.js <history.db> [days=30] [timeZone=the server's own] [config.json]
// Every alert moment of the last `days` is judged from the days before it only, as the live app would have judged it
// then. Prints per camera: alerts, how many are unusual, and for a person on "only unusual" what reaches them.
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { claudeMaySee, parseConfig, type CameraConfig } from "./config.js";
import { keyLabel, localClock, UnusualModel, type Sighting } from "./unusual.js";
import { isHeard } from "./moments.js";

const [file, daysArg, tzArg, configFile] = process.argv.slice(2);
if (!file) {
  console.error("usage: unusual-replay <history.db> [days] [timeZone] [config.json]");
  process.exit(2);
}
const days = Number(daysArg ?? 30);
const timeZone = tzArg ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
const config = configFile ? parseConfig(JSON.parse(readFileSync(configFile, "utf8"))) : null;
const settings = { windowDays: 42, minHistoryDays: 14, minScore: 0.75, ...(config?.unusual ?? {}) };
const camOf = (id: string): Pick<CameraConfig, "notify" | "alerts"> =>
  config?.cameras.find((c) => c.id === id) ?? { alerts: { labels: ["person", "car"] }, notify: undefined };

// Where Claude checks (describe, outdoor), only what it checked as real teaches the model, as in the app with a key.
const checkedOnly = new Set((config?.cameras ?? []).filter(claudeMaySee).map((c) => c.id));

const db = new Database(file, { readonly: true, fileMustExist: true });
const heap0 = process.memoryUsage().heapUsed;
const t0 = performance.now();
const rows = db.prepare("SELECT id, camera, start, objects, severity, hushed, json_extract(verdict, '$.status') AS status FROM moments ORDER BY start").all() as {
  id: string; camera: string; start: number; objects: string; severity: string; hushed: number; status: string | null;
}[];
const sightings: Sighting[] = rows
  .filter((r) => !r.hushed)
  .map((r) => ({ camera: r.camera, start: r.start, objects: JSON.parse(r.objects), checked: r.status === "verified" || r.status === "unsure" }));
const model = new UnusualModel(sightings, { ...settings, timeZone, checkedOnly });
db.close();
const buildMs = performance.now() - t0;
const heapMb = (process.memoryUsage().heapUsed - heap0) / 1e6;

const end = rows.at(-1)!.start;
const from = end - days * 86400;
const clock = localClock(timeZone);
const hhmm = (t: number) => {
  const m = clock(t).minute;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};
const date = (t: number) => new Date(t * 1000).toLocaleDateString("en-CA", { timeZone });

type Tally = { alerts: number; hushed: number; judged: number; unusual: number; unusualReal: number; real: number; realJudged: number; realUsual: number };
const per = new Map<string, Tally>();
const examples: string[] = [];
const hist: Record<string, number[]> = {}; // score histogram per camera, tenths
const realScores: Record<string, number[]> = {}; // scores of the alerts Claude didn't hush
let lookups = 0;
const t1 = performance.now();
for (const r of rows) {
  if (r.start < from || r.severity !== "alert") continue;
  const objects = JSON.parse(r.objects) as string[];
  if (isHeard({ objects })) continue;
  const t = per.get(r.camera) ?? { alerts: 0, hushed: 0, judged: 0, unusual: 0, unusualReal: 0, real: 0, realJudged: 0, realUsual: 0 };
  per.set(r.camera, t);
  t.alerts++;
  if (r.hushed) t.hushed++;
  else t.real++;
  const label = keyLabel(objects, camOf(r.camera));
  const j = label ? model.judge(r.camera, label, r.start) : null;
  lookups++;
  if (!j) continue;
  t.judged++;
  const bucket = Math.min(9, Math.floor(j.score * 10));
  (hist[r.camera] ??= Array(10).fill(0))[bucket]++;
  if (!r.hushed) (realScores[r.camera] ??= []).push(j.score);
  if (!r.hushed) t.realJudged++;
  if (j.unusual) {
    t.unusual++;
    if (!r.hushed) t.unusualReal++;
    examples.push(`${r.camera}\t${label}\t${date(r.start)} ${hhmm(r.start)}\t${r.hushed ? "hushed" : "real"}\tscore ${j.score}\t${j.days}/${j.of} days\t${j.why}`);
  } else if (!r.hushed) t.realUsual++;
}
const lookupUs = ((performance.now() - t1) * 1000) / Math.max(1, lookups);

console.log(`history: ${rows.length} moments (${sightings.length} not hushed), ${date(rows[0].start)} to ${date(end)}`);
console.log(`model: read + built in ${buildMs.toFixed(0)} ms, ~${heapMb.toFixed(1)} MB heap; ${lookupUs.toFixed(1)} µs per judged moment (first look, no cache)`);
console.log(`settings: ${JSON.stringify(settings)}, last ${days} days, ${timeZone}, Claude-checked only on: ${[...checkedOnly].join(", ") || "none"}\n`);
console.log("camera\talerts\thushed\tjudged\tunusual(all)\tunusual(real)\treal alerts\t'only unusual': held back/day\tkept/day");
for (const [cam, t] of [...per].sort()) {
  const held = t.realUsual / days;
  const kept = (t.real - t.realUsual) / days;
  console.log(`${cam}\t${t.alerts}\t${t.hushed}\t${t.judged}\t${t.unusual}\t${t.unusualReal}\t${t.real}\t${held.toFixed(2)}\t${kept.toFixed(2)}`);
}
console.log("\nscores of judged alerts, by tenths (0.0-0.1 ... 0.9-1.0):");
for (const [cam, h] of Object.entries(hist).sort()) console.log(`${cam}\t${h.join(" ")}`);
console.log("\nalerts not hushed that would be unusual, per minScore (0.6 / 0.7 / 0.8 / 0.9):");
for (const [cam, sc] of Object.entries(realScores).sort()) console.log(`${cam}\t${[0.6, 0.7, 0.8, 0.9].map((m) => sc.filter((x) => x >= m).length).join(" / ")} of ${sc.length}`);
console.log(`\nflagged (${examples.length}):`);
for (const e of examples) console.log(e);
