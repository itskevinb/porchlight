import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { render } from "../src/metrics.js";

// TEST-5: a labelled counter that only appears at its first inc() starts at 1, and increase() over a single sample
// is 0, so PorchlightNotifyFailing missed the first failed push after every app start (checked with promtool: the
// rule test "first failed push after an app start" in deploy/monitoring/alerts-porchlight.test.yml).
const RULES = path.join(import.meta.dirname, "../../../deploy/monitoring/alerts-porchlight.yml");

/** Every (metric, result) pair an alert rule selects with result="x" or result=~"x|y", for the app's own metrics. */
function ruleResults(rules: string, names: Set<string>): string[] {
  const out = new Set<string>();
  for (const m of rules.matchAll(/(porchlight_[a-z_]+)\{([^}]*)\bresult=~?"([^"]+)"/g)) {
    if (!names.has(m[1])) continue;
    const provider = m[2].match(/provider="([^"]+)"/)?.[1];
    for (const r of m[3].split("|")) {
      if (m[1] === "porchlight_vision_attempts_total") {
        // Bypass is verifier-only. All other selected outcomes exist for every picture task.
        for (const task of r === "bypassed" ? ["verification"] : ["verification", "match", "delivery", "reminder"]) {
          out.add(`${m[1]}{provider="${provider}",result="${r}",task="${task}"}`);
        }
      } else out.add(`${m[1]}{result="${r}"}`);
    }
  }
  return [...out].sort();
}

describe("metrics at start", () => {
  const text = render(); // nothing has counted yet in this file
  const names = new Set([...text.matchAll(/^# TYPE (\S+) /gm)].map((m) => m[1]));

  it.skipIf(!existsSync(RULES))("show every result an alert rule reads at 0, before anything happened (deploy/ isn't in the public export)", () => {
    const wanted = ruleResults(readFileSync(RULES, "utf8"), names);
    expect(wanted).toContain('porchlight_notifications_total{result="failed"}');
    expect(wanted).toContain('porchlight_offsite_uploads_total{result="failed"}');
    expect(wanted).toContain('porchlight_verifier_checks_total{result="retry"}');
    expect(wanted).toContain('porchlight_vision_attempts_total{provider="claude",result="bypassed",task="verification"}');
    for (const series of wanted) expect(text, series).toContain(`${series} 0\n`);
  });

  it("count failed pushes from 0", () => {
    expect(text).toContain('porchlight_notifications_total{result="failed"} 0\n');
  });

  it("count unchecked alerts from 0 on every camera Claude checks, once the verifier starts (PorchlightAlertUnchecked)", async () => {
    const { createVerifier } = await import("../src/verifier.js");
    const cam = (id: string, indoor: boolean) => ({ id, name: id, live: { tile: id, full: id }, indoor, describe: !indoor });
    createVerifier({ cameras: [cam("porch", false), cam("kitchen", true)], source: {} as never, describer: {} as never, store: {} as never, maxPerHour: 1 });
    const now = render();
    expect(now).toContain('porchlight_verifier_unchecked_total{camera="porch",reason="failed"} 0\n');
    expect(now).toContain('porchlight_verifier_unchecked_total{camera="porch",reason="no_snapshot"} 0\n');
    expect(now).not.toContain('camera="kitchen"');
  });

  it("the MQTT gauge has no sample until the Home Assistant link starts (PorchlightMqttDown stays quiet while it's off)", () => {
    // the old bridge's gauge (removed 2026-10-17) is back with homeassistant.ts (2026-11-30); a link that isn't set up
    // must not look like a broker that's down
    expect(names.has("porchlight_mqtt_connected")).toBe(true);
    expect(text).not.toMatch(/^porchlight_mqtt_connected /m);
  });
});
