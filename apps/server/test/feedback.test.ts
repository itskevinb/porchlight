import express from "express";
import { listenLocal } from "./listen.js";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { CameraConfig } from "../src/config.js";
import { createFeedback, FeedbackStore } from "../src/feedback.js";
import { isAdmin } from "../src/admin.js";
import type { Track } from "../src/grouping.js";
import { createNotifier, type NotifyPayload } from "../src/notifier.js";
import type { SearchFn } from "../src/search.js";
import { memorySource, moment } from "./memory-source.js";

const NOW = 1_800_000_000;
const unit = (...v: number[]) => {
  const n = Math.hypot(...v);
  return Array.from({ length: 8 }, (_, i) => (v[i] ?? 0) / n);
};
const track = (id: string, label: string, box: [number, number, number, number]): Track => ({
  id, camera: "front_porch", label, start: NOW - 100, end: NOW - 90, score: 0.7, box, zones: [], snapshot: `2026-10-18/${id}.jpg`,
});

function setup() {
  const tracks: Record<string, Track> = {
    ghost: track("ghost", "person", [0.1, 0.2, 0.2, 0.6]), // the decoration, marked
    ghost2: track("ghost2", "person", [0.11, 0.21, 0.21, 0.61]), // same thing again
    visitor: track("visitor", "person", [0.12, 0.2, 0.22, 0.6]), // a real person in the same spot
    far: track("far", "person", [0.7, 0.2, 0.8, 0.6]), // looks the same, elsewhere
    dog: track("dog", "dog", [0.1, 0.2, 0.2, 0.6]),
    late: track("late", "person", [0.1, 0.2, 0.2, 0.6]), // close-up not ready yet
  };
  const vecs: Record<string, number[]> = { ghost: unit(1, 0.1), ghost2: unit(1, 0.15), visitor: unit(0.6, 1), far: unit(1, 0.12), dog: unit(1, 0.1) };
  const moments = Object.keys(tracks).map((id) => moment({ id: `m-${id}`, cameraId: "front_porch", start: NOW - 100, eventIds: [id], key: id }));
  const src = memorySource(moments);
  src.tracksOf = async (m) => m.eventIds.map((id) => tracks[id]);
  const asked: Record<string, string>[] = [];
  const search = (async () => []) as SearchFn;
  search.vectors = async (ids, crops) => (asked.push(crops), Object.fromEntries(ids.filter((i) => vecs[i]).map((i) => [i, vecs[i]])));
  const store = new FeedbackStore(null);
  const fb = createFeedback({ store, source: src, search, now: () => NOW, log: () => {} });
  const m = (id: string) => moments.find((x) => x.id === `m-${id}`)!;
  return { fb, m, vecs, asked, store, src };
}

describe("mark incorrect", () => {
  it("hushes the marked moment and look-alikes in the same place with the same label, not real visitors", async () => {
    const s = setup();
    await s.fb.mark(s.m("ghost"), "avery");
    expect(s.fb.hushOf("m-ghost")).toEqual({ why: "marked" });
    expect(s.asked[0]).toEqual({ ghost: "2026-10-18/ghost.jpg" }); // the crop goes along: embedded at once if not indexed
    expect(await s.fb.check(s.m("ghost2"))).toMatchObject({ why: "lookalike" });
    expect(s.fb.hushOf("m-ghost2")).toMatchObject({ why: "lookalike" });
    expect(await s.fb.check(s.m("visitor"))).toBeNull();
    expect(await s.fb.check(s.m("far"))).toBeNull();
    expect(await s.fb.check(s.m("dog"))).toBeNull();
  });

  it("tries a close-up that wasn't ready again, and undoes cleanly", async () => {
    const s = setup();
    await s.fb.mark(s.m("ghost"), "avery");
    expect(await s.fb.check(s.m("late"))).toBeNull();
    s.vecs.late = s.vecs.ghost2;
    expect(await s.fb.check(s.m("late"))).toMatchObject({ why: "lookalike" });
    s.fb.keepReal("m-late"); // "this one is real"
    expect(s.fb.hushOf("m-late")).toBeNull();
    expect(await s.fb.check(s.m("late"))).toBeNull();
    await s.fb.check(s.m("ghost2"));
    expect(s.fb.unmark("m-ghost")).toBe(true); // "not incorrect": the mark and what it hushed
    expect([s.fb.hushOf("m-ghost"), s.fb.hushOf("m-ghost2")]).toEqual([null, null]);
  });

  it("can't learn from a moment whose close-up isn't ready", async () => {
    const s = setup();
    await expect(s.fb.mark(s.m("late"), "avery")).rejects.toThrow(/close-up/);
  });

  it("routes are for admins; undo on a look-alike keeps it real", async () => {
    const s = setup();
    const app = express();
    app.use((req, _res, next) => ((req as unknown as { user: object }).user = { name: "avery", admin: req.headers["x-user"] !== "jo" }, next()));
    app.use("/api/moments", s.fb.router(async (_req, id) => s.m(id.replace(/^m-/, "")), (req) => isAdmin(true, req)));
    const server = await listenLocal(app);
    const url = (p: string) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/moments/${p}`;
    try {
      expect((await fetch(url("m-ghost/incorrect"), { method: "POST", headers: { "x-user": "jo" } })).status).toBe(403);
      expect(await (await fetch(url("m-ghost/incorrect"), { method: "POST" })).json()).toEqual({ hush: { why: "marked" } });
      expect((await fetch(url("m-late/incorrect"), { method: "POST" })).status).toBe(409);
      await s.fb.check(s.m("ghost2"));
      expect(await (await fetch(url("m-ghost2/correct"), { method: "POST" })).json()).toEqual({ hush: null });
      expect(s.store.data.real["m-ghost2"]).toBe(NOW);
    } finally {
      server.close();
    }
  });

  it("non-admins can still list and open moments with the feedback router mounted (FEEDBACK-403)", async () => {
    const { mkdtempSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { AuthStore } = await import("../src/auth.js");
    const { createApp } = await import("../src/app.js");
    const { parseConfig } = await import("../src/config.js");
    const s = setup();
    const auth = new AuthStore(path.join(mkdtempSync(path.join(os.tmpdir(), "porchlight-fb-auth-")), "auth.json"));
    const viewer = auth.addUser("sam", "Sam", false).user;
    const cookie = `porchlight_session=${auth.startSession(viewer.id, "t")}`;
    const config = parseConfig({
      cameras: [{ id: "front_porch", name: "Front porch", streams: { detect: "porch_cam" }, live: { tile: "porch_cam", full: "porch_cam" } }],
      auth: { rpId: "x.example", origins: ["https://x.example"], publicUrl: "https://x.example", trustProxy: "loopback" },
    });
    const { app } = createApp({ config, source: s.src, auth, feedback: s.fb });
    const server = await listenLocal(app);
    const url = (p: string) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/moments${p}`;
    try {
      const list = await fetch(url(""), { headers: { cookie } });
      expect(list.status).toBe(200);
      expect((await list.json()).moments.length).toBeGreaterThan(0);
      expect((await fetch(url("/m-visitor"), { headers: { cookie } })).status).toBe(200);
      expect((await fetch(url("/m-ghost/incorrect"), { method: "POST", headers: { cookie } })).status).toBe(403);
    } finally {
      server.close();
    }
  });

  it("a hushed moment doesn't push and doesn't use up the camera's cooldown", async () => {
    const sent: NotifyPayload[] = [];
    let hushed = true;
    const n = createNotifier({ channels: [async (p) => void sent.push(p)], publicUrl: "https://pl.example", cooldownSeconds: 60, now: () => NOW, log: () => {}, suppress: async () => hushed });
    const cam = { id: "front_porch", name: "Front porch", notify: { labels: ["person"] } } as CameraConfig;
    const v = { status: "verified" as const, checked: "person", actual: "person", description: "A person.", model: "m", at: NOW };
    expect(await n.onVerdict(moment({ id: "a", cameraId: "front_porch", start: NOW - 5 }), cam, v)).toBeNull();
    hushed = false;
    expect(await n.onVerdict(moment({ id: "b", cameraId: "front_porch", start: NOW - 5 }), cam, v)).not.toBeNull();
    expect(sent.map((p) => p.moment_id)).toEqual(["b"]);
  });
});
