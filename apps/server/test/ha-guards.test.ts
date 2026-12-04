import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The guards from the Home Assistant link the owner removed on 2026-10-16 and asked back for on 2026-11-30 "with something
// like that" (docs/api-design.md §2). Guard 1 (Claude-gated states) and 3 (retained topics cleared) are tested in
// presence.test.ts and homeassistant.test.ts; these scan the code for the other two.

const SRC = path.join(import.meta.dirname, "../src");
const files = readdirSync(SRC).filter((f) => f.endsWith(".ts"));
const code = (f: string) => readFileSync(path.join(SRC, f), "utf8");

describe("Home Assistant guards", () => {
  it("guard 2, no duplicate pushes: nothing in the server calls HA's notify or webhook API (Porchlight pushes itself)", () => {
    const bad = files.filter((f) => /\/api\/(webhook|services\/notify)|notify\.mobile_app|mobile_app_|:8123\b/.test(code(f)));
    expect(bad).toEqual([]);
  });

  it("guard 4, loose coupling: no MQTT library, and the client has no SUBSCRIBE packet (it can't be told anything)", () => {
    const pkg = JSON.parse(readFileSync(path.join(SRC, "../package.json"), "utf8")) as { dependencies?: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {}).filter((d) => /mqtt/i.test(d))).toEqual([]);
    expect(files.filter((f) => /from ["'](mqtt|mqtt-packet|async-mqtt)["']/.test(code(f)))).toEqual([]);
    const wire = code("mqttwire.ts");
    // SUBSCRIBE is packet type 8 (first byte 0x82), UNSUBSCRIBE 10 (0xa2)
    expect(wire).not.toMatch(/SUBSCRIBE\s*:|0x82|0xa2|\b8\s*<<\s*4|\b10\s*<<\s*4/i);
    // and the only MQTT client is made by the Home Assistant link
    expect(files.filter((f) => /import\s*\{[^}]*\bcreateMqtt\b[^}]*\}\s*from/.test(code(f)))).toEqual(["homeassistant.ts"]);
  });
});
