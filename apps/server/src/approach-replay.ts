// Replay of the approach check (approach.ts) over a copy of the detector's folder, read-only:
//   node dist/approach-replay.js <detectDir> <zones.json> <camera> [since: an ISO time, default 14 days ago]
// Prints every person track with its label and the sizes behind it, then how many got each. Events with a path also
// show how the label changed along the way: label@seconds. The zones are today's: the events don't say what they were.
import { EventLog } from "./eventlog.js";
import { approachOf, hasLeft, houseSize } from "./approach.js";
import { ZoneStore } from "./zones.js";

const [dir, zonesFile, camera, since] = process.argv.slice(2);
if (!dir || !zonesFile || !camera) {
  console.error("usage: approach-replay <detectDir> <zones.json> <camera> [since]");
  process.exit(2);
}
const now = Date.now() / 1000;
const house = houseSize(new ZoneStore(zonesFile).get(camera));
if (!house) {
  console.error(`${camera} has no alert zone for people with a minSize: the approach check is off there`);
  process.exit(1);
}
const from = since ? Date.parse(since) / 1000 : now - 14 * 86400;
const pct = (h: number) => String(Math.round(h * 100)).padStart(3);
const counts: Record<string, number> = {};
for (const t of new EventLog(dir).tracks(from, now).filter((x) => x.camera === camera && x.label === "person")) {
  const a = approachOf(t, house)!;
  counts[a.label] = (counts[a.label] ?? 0) + 1;
  const steps: string[] = [];
  for (let n = 1; n <= (t.path?.length ?? 0); n++) {
    const l = approachOf({ ...t, end: null, held: undefined, path: t.path!.slice(0, n) }, house)!.label;
    if (!steps.at(-1)?.startsWith(`${l}@`)) steps.push(`${l}@${t.path![n - 1][0]}`);
  }
  console.log(`${t.id} ${new Date(t.start * 1000).toISOString().slice(5, 19)} ${a.seconds.toFixed(0).padStart(4)} s  first${pct(a.first)} tallest${pct(a.tallest)} now${pct(a.now)}  ${a.label}${hasLeft(a) ? " (left)" : ""}  ${steps.join(" ")}`);
}
console.log(counts);
