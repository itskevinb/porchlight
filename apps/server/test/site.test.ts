import { describe, expect, it } from "vitest";
import { listenLocal } from "./listen.js";
import express from "express";
import type { AddressInfo } from "node:net";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SiteStore, siteRoutes, validTimeZone } from "../src/site.js";

async function serve(o: { vision?: "sol" | "claude-with-sol" | "claude" | "off"; admin?: boolean; claude?: "server" | "app" | null; check?: (k: string) => Promise<string | null> }) {
  const dir = mkdtempSync(path.join(tmpdir(), "porchlight-site-"));
  const store = new SiteStore(dir);
  let restarts = 0;
  const app = express();
  app.use(express.json());
  app.use("/s", siteRoutes({ store, vision: o.vision, isAdmin: () => o.admin ?? true, timeZone: "UTC", claude: o.claude ?? null, check: o.check ?? (async () => null), restart: () => restarts++ }));
  const server = await listenLocal(app);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/s`;
  const put = (body: unknown) => fetch(base, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { dir, store, base, put, restarts: () => restarts, close: () => server.close() };
}

describe("install settings", () => {
  it.each(["sol", "claude-with-sol", "claude", "off"] as const)("reports the active picture route %s without a credential", async (vision) => {
    const s = await serve({ vision, claude: "server" });
    const response = await (await fetch(s.base)).json();
    expect(response).toEqual({ vision, claude: "server", timeZone: "UTC", boot: expect.any(String), storage: null });
    s.close();
  });

  it("knows real time zones", () => {
    expect(validTimeZone("America/New_York")).toBe(true);
    expect(validTimeZone("Mars/Olympus")).toBe(false);
  });

  it("admins set the time zone and a checked Claude key (0600), then the app restarts", async () => {
    const s = await serve({});
    expect((await (await fetch(s.base)).json())).toMatchObject({ timeZone: "UTC", claude: null, boot: expect.any(String) });
    expect((await s.put({ timeZone: "Mars/Olympus" })).status).toBe(400);
    expect((await s.put({ timeZone: "America/New_York", claudeKey: "test-api-key" })).status).toBe(200);
    expect(s.store.read().timeZone).toBe("America/New_York");
    expect(s.store.key()).toBe("test-api-key");
    expect(statSync(path.join(s.dir, "secrets", "anthropic_api_key")).mode & 0o777).toBe(0o600);
    expect(s.restarts()).toBe(1);
    await s.put({ claudeKey: null });
    expect(s.store.key()).toBeNull();
    s.close();
  });

  it("saves the space limit without restarting the app", async () => {
    const s = await serve({});
    const r = await s.put({ maxUsePercent: 85 });
    expect(await r.json()).toMatchObject({ ok: true, restarting: false });
    expect(s.store.read().storage).toEqual({ maxUsePercent: 85 });
    expect((await s.put({ maxUsePercent: 0 })).status).toBe(200); // off
    expect((await s.put({ maxUsePercent: 20 })).status).toBe(400); // too low to be sensible
    expect(s.restarts()).toBe(0);
    s.close();
  });

  it("refuses a key Anthropic rejects, one set on the server, and non-admins", async () => {
    const bad = await serve({ check: async () => "Anthropic doesn't accept that key" });
    const r = await bad.put({ claudeKey: "nope" });
    expect(r.status).toBe(400);
    expect(bad.store.key()).toBeNull();
    expect(bad.restarts()).toBe(0);
    bad.close();
    const server = await serve({ claude: "server" });
    expect((await server.put({ claudeKey: "test-key-x" })).status).toBe(409);
    server.close();
    const user = await serve({ admin: false });
    expect((await fetch(user.base)).status).toBe(403);
    user.close();
  });
});
