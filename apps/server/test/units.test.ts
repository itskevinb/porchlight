import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { expiryProblem } from "./expiry.js";

// Restart storms are the failure this project was built to stop: camera.ui's 02:00 restart storm (rule 3), the
// recorder's fixed 5 s restart re-dialling the wedged porch_cam camera ~10x a minute for 8 h (2026-10-22, 4eadf99), the
// eraser's path unit restarting it until start-limit-hit (2026-10-21, 46af62d), the sound decoder's backoff that never
// reset (7661df3). So every systemd service in deploy/ that restarts itself backs off (RestartSteps +
// RestartMaxDelaySec, like porchlight-record@.service), and timers re-arm from boot / last run, never a wall clock.
// The services below predate this check and restart at a fixed delay; each names why, until when, and who said yes.
const FIXED_DELAY_OK: Record<string, { why: string; until: string; approved: string }> = Object.fromEntries(
  [
    ["porchlight.service", "the app: no camera connection of its own, users want it back in 5 s"],
    ["porchlight-search.service", "CLIP service: local only, no camera connection"],
    ["porchlight-detect.service", "reads the go2rtc restream; 10 s fixed. Review: a crash loop re-reads 4 streams every 10 s"],
    ["porchlight-sound.service", "reads the go2rtc restream audio; its own decoder backoff runs inside (7661df3)"],
    ["porchlight-aim.service", "one go2rtc frame per camera every 5 min; 30 s fixed"],
  ].map(([unit, why]) => [unit, { why, until: "2027-05-18", approved: "owner 2026-11-18" }]),
);

const DEPLOY = path.join(import.meta.dirname, "../../../deploy");
function units(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? units(p) : /\.(service|timer)$/.test(f) ? [p] : [];
  });
}
const keys = (text: string) => {
  const kv = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m = /^\s*([A-Za-z]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) kv.set(m[1], m[2]);
  }
  return kv;
};
const UNIT: Record<string, number> = { "": 1, s: 1, sec: 1, m: 60, min: 60, h: 3600, hr: 3600 };
/** A systemd time span with one unit (300, 5min, 1h), in seconds. */
export const seconds = (v: string | undefined) => {
  const m = /^(\d+)\s*([a-z]*)$/.exec(v ?? "");
  return m && m[2] in UNIT ? Number(m[1]) * UNIT[m[2]] : NaN;
};

/** What is wrong with one unit file's restart/timer settings, as messages that name the fix. */
export function unitProblems(name: string, text: string): string[] {
  const kv = keys(text);
  const out: string[] = [];
  if (name.endsWith(".timer")) {
    if (kv.has("OnCalendar"))
      out.push(`${name}: OnCalendar re-arms at a wall-clock instant (rule 3). Use OnBootSec= + OnUnitActiveSec= like porchlight-upkeep.timer`);
    return out;
  }
  const restart = kv.get("Restart");
  if (!restart || restart === "no" || FIXED_DELAY_OK[name]) return out;
  if (!kv.has("RestartSteps") || !(seconds(kv.get("RestartMaxDelaySec")) >= 60))
    out.push(
      `${name}: Restart=${restart} at a fixed RestartSec hammers whatever it connects to while it keeps failing. ` +
        `Back off like porchlight-record@.service: RestartSteps=6 and RestartMaxDelaySec=300`,
    );
  return out;
}

// deploy/ stays private: the public tree has no systemd units (compose caps each container instead).
describe.skipIf(!existsSync(DEPLOY))("systemd units in deploy/", () => {
  it("restart with a backoff and re-arm timers monotonically", () => {
    const found = units(DEPLOY).flatMap((p) => unitProblems(path.basename(p), readFileSync(p, "utf8")));
    expect(found, found.join("\n")).toEqual([]);
  });

  // Rule 2: camera.ui leaked 2,066 ffmpegs. Every service has hard caps, oneshots included (DEPLOY-10).
  it("cap every service's memory and tasks (rule 2)", () => {
    const uncapped = units(DEPLOY)
      .filter((p) => p.endsWith(".service"))
      .filter((p) => {
        const kv = keys(readFileSync(p, "utf8"));
        return !kv.get("MemoryMax") || !kv.get("TasksMax");
      })
      .map((p) => `${path.basename(p)}: no MemoryMax= or TasksMax= (rule 2): size them from a measurement (systemctl show -p MemoryPeak)`);
    expect(uncapped, uncapped.join("\n")).toEqual([]);
  });

  it("every fixed-delay exception still exists, says why, until when, and who approved it", () => {
    const names = new Set(units(DEPLOY).map((p) => path.basename(p)));
    for (const [unit, e] of Object.entries(FIXED_DELAY_OK)) {
      expect(names.has(unit), `${unit} is gone: drop its exception`).toBe(true);
      expect(expiryProblem(unit, e.until)).toBeNull();
      expect(e.why.length > 10 && e.approved.length > 3, unit).toBe(true);
    }
  });
});

describe("exception expiry (DEPLOY-20)", () => {
  const day = 86_400_000;
  const until = "2027-05-18";
  const t = new Date(until).getTime();
  it("fails in CI from 30 days before, so a lapse is found on a PR", () => {
    expect(expiryProblem("x", until, t - 40 * day, true)).toBeNull();
    expect(expiryProblem("x", until, t - 20 * day, true)).toMatch(/expires 2027-05-18 \(in 20 days\)/);
    expect(expiryProblem("x", until, t + day, true)).toMatch(/expired 2027-05-18/);
  });
  it("only warns elsewhere, so it never blocks a deploy (install.sh runs npm test)", () => {
    expect(expiryProblem("x", until, t + day, false)).toBeNull();
    expect(expiryProblem("x", "never", t, true)).toBeNull();
    expect(expiryProblem("x", "soon", t, false)).toMatch(/YYYY-MM-DD/);
  });
});

describe("unit time spans", () => {
  it("reads the units systemd allows here", () => {
    expect([seconds("300"), seconds("5min"), seconds("1h"), seconds("90s")]).toEqual([300, 300, 3600, 90]);
    expect(seconds("5 weeks")).toBeNaN();
  });
});
