import { describe, expect, it } from "vitest";
import { haLine, keyState } from "../src/apikeys";
import { describe as say } from "../src/audit";

describe("API and Home Assistant page helpers", () => {
  it("a key is working, revoked or expired", () => {
    expect(keyState({ revoked: null, expires: null }, 100)).toBe("working");
    expect(keyState({ revoked: null, expires: 200 }, 100)).toBe("working");
    expect(keyState({ revoked: null, expires: 100 }, 100)).toBe("expired");
    expect(keyState({ revoked: 50, expires: 200 }, 100)).toBe("revoked");
  });

  it("says what the Home Assistant link is doing, with the broker's reason", () => {
    expect(haLine(null)).toBe("Not set up on this install (mqtt in the config)");
    expect(haLine({ mode: "off", why: "no MQTT_PASSWORD credential" })).toBe("Off: no MQTT_PASSWORD credential");
    expect(haLine({ mode: "on", connected: true, broker: "10.0.0.42:1883", entities: 18 })).toBe("Connected to 10.0.0.42:1883 · 18 entities");
    expect(haLine({ mode: "on", connected: false, broker: "10.0.0.42:1883", lastError: "broker refused: bad user name or password" })).toBe(
      "Not connected to 10.0.0.42:1883: broker refused: bad user name or password",
    );
    expect(haLine({ mode: "removed" })).toMatch(/removed/);
  });

  it("the audit log names a key's use by its route", () => {
    expect(say({ at: 1, kind: "api", user: { id: "apikey:1", name: "HomeHub (API key)" }, ip: null, detail: "GET /api/v1/state" }, (c) => c)).toBe("Used the API (/state)");
  });
});
