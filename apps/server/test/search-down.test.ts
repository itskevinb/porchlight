import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { listenLocal } from "./listen.js";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Config } from "../src/config.js";
import { createFeedback, FeedbackStore } from "../src/feedback.js";
import { searchClient } from "../src/search.js";
import { WatchStore, watchRoutes } from "../src/watches.js";
import { ApiKeyStore } from "../src/apikeys.js";
import { apiV1 } from "../src/apiv1.js";
import { memorySource, moment } from "./memory-source.js";
import { camera, testConfig } from "./fixtures.js";

// Every route that needs the CLIP search service answers 503 with the service's own message when it is down, from one
// error handler in createApp (2026-11-18: Mark incorrect answered 500 "Porchlight answered 500" on a local copy with
// search down, and the Alerts in your words preview did the same; Find and More like this each caught it by hand).
const config: Config = testConfig({ cameras: [camera("back_yard", "Back yard", { live: { tile: "yard", full: "yard" } })] });

describe("search service down", () => {
  it("answers 503 Search isn't running on every route that needs it", () => check("http://127.0.0.1:1", "Search isn't running")); // nothing listens on port 1

  // TEST-11: up but failing (a 500 from a crashed request) goes through the same one handler
  it("answers 503 with the service's status when it answers an error", async () => {
    const broken = await listenLocal(createServer((_req, res) => res.writeHead(500).end("boom")));
    try {
      await check(`http://127.0.0.1:${(broken.address() as AddressInfo).port}`, "Search answered 500");
    } finally {
      broken.close();
    }
  });
});

async function check(searchUrl: string, error: string) {
  {
    const m = moment({ id: "r1", cameraId: "back_yard", cameraName: "Back yard", start: 100, end: 110, severity: "alert", objects: ["person"], eventIds: ["t1"], key: "t1" });
    const source = memorySource([m]);
    source.tracksOf = async () => [{ id: "t1", camera: "back_yard", label: "person", start: 100, end: 110, score: 0.7, box: [0.1, 0.1, 0.2, 0.2], zones: [], snapshot: "d/t1.jpg" }];
    source.momentsForTracks = async () => new Map();
    const search = searchClient(searchUrl, 2000);
    const feedback = createFeedback({ store: new FeedbackStore(null), source, search, log: () => {} });
    const watches = watchRoutes({ store: new WatchStore(null), cameras: config.cameras, source, search, confirmed: new Set() });
    // /api/v1's search routes (a key with moments:read) go through the same one handler
    const keys = new ApiKeyStore(null);
    const { token } = keys.create({ name: "t", scopes: ["moments:read", "control"], cameras: null, remote: false, expiresDays: null, by: { id: "k", name: "K" } });
    const v1 = apiV1({ store: keys, presence: { state: () => [], subscribe: () => () => {} }, cameras: config.cameras, audit: () => {} });
    const { app } = createApp({ config, source, search, setup: { "/api/watches": watches }, feedback, v1 });
    const server = await listenLocal(app);
    const url = (p: string) => `http://127.0.0.1:${(server.address() as AddressInfo).port}${p}`;
    const post = (p: string, body: object = {}) => fetch(url(p), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      for (const [name, r] of [
        ["Mark incorrect", await post("/api/moments/r1/incorrect")],
        ["Alerts in your words preview", await post("/api/watches/preview", { text: "a red car" })],
        ["Find", await post("/api/search", { q: "a red car" })],
        ["More like this", await fetch(url("/api/moments/r1/similar"))],
        ["API search", await fetch(url("/api/v1/search"), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ q: "a red car" }) })],
        ["API more like this", await fetch(url("/api/v1/moments/r1/similar"), { headers: { authorization: `Bearer ${token}` } })],
        ["API mark incorrect", await fetch(url("/api/v1/moments/r1/incorrect"), { method: "POST", headers: { authorization: `Bearer ${token}` } })],
      ] as const) {
        expect([name, r.status, await r.text()]).toEqual([name, 503, JSON.stringify({ error })]);
      }
    } finally {
      server.close();
    }
  }
}
