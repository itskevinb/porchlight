import { describe, expect, it } from "vitest";
import { listenLocal } from "./listen.js";
import type { AddressInfo } from "node:net";
import { createApp, FrameCache, type AppParts, type AskFn } from "../src/app.js";
import { memorySource, moment } from "./memory-source.js";
import { camera, testAuth, testConfig } from "./fixtures.js";
import { AskBusy } from "../src/asker.js";
import type { Config } from "../src/config.js";
import { VerdictStore } from "../src/verdicts.js";
import { titleWithNames, type FaceService } from "../src/faces.js";

const config: Config = testConfig({
  cameras: [
    camera("back_yard", "Back yard", { live: { tile: "yard_cam_720", full: "yard_cam" }, describe: true }),
    camera("front_porch", "Front porch", { live: { tile: "porch_cam", full: "porch_cam" }, describe: true }),
  ],
});

const moments = [
  moment({ id: "r1", cameraId: "back_yard", cameraName: "Back yard", start: 100, end: 110, severity: "alert", reviewed: false, objects: ["dog"], title: "Dog", eventIds: ["e1"] }),
  moment({ id: "r2", cameraId: "front_porch", cameraName: "Front porch", start: 200, end: null, severity: "detection", reviewed: true, objects: ["person"], title: "Person", eventIds: ["e2"] }),
  moment({ id: "r3", cameraId: "some_other_cam", start: 300, end: 301, severity: "alert", objects: [] }),
];

async function withServer(
  fn: (base: string, source: ReturnType<typeof memorySource>) => Promise<void>,
  verdicts?: VerdictStore,
  makeAsk?: AppParts["makeAsk"],
) {
  const source = memorySource(moments);
  const { app } = createApp({ config, source, verdicts, makeAsk });
  const server = await listenLocal(app);
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, source);
  } finally {
    server.close();
  }
}

describe("api", () => {
  it("runs the decorators on every moment it hands out; a throwing one leaves the moment as it was", async () => {
    const source = memorySource(moments);
    const { app } = createApp({
      config, source,
      decorators: [
        (m) => (m.id === "r1" ? { ...m, unusual: { score: 0.9, why: "a dog at 3 AM" } } : m),
        (m) => {
          if (m.id === "r2") throw new Error("broken");
          return m;
        },
      ],
    });
    const server = await listenLocal(app);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { moments: list } = await (await fetch(`${base}/api/moments`)).json();
      expect(list.find((m: { id: string }) => m.id === "r1").unusual).toEqual({ score: 0.9, why: "a dog at 3 AM" });
      expect(list.find((m: { id: string }) => m.id === "r2").title).toBe("Person");
      expect((await (await fetch(`${base}/api/moments/r1`)).json()).moment.unusual).toMatchObject({ score: 0.9 });
    } finally {
      server.close();
    }
  });
  it("lists moments newest first, only configured cameras", () =>
    withServer(async (base) => {
      const body = await (await fetch(`${base}/api/moments`)).json();
      expect(body.moments.map((m: { id: string }) => m.id)).toEqual(["r2", "r1"]);
      expect(body.moments[1]).toMatchObject({ cameraId: "back_yard", title: "Dog" });
    }));

  it("rejects an unknown camera filter", () =>
    withServer(async (base) => {
      expect((await fetch(`${base}/api/moments?camera=nope`)).status).toBe(400);
    }));

  it("summarizes since a time", () =>
    withServer(async (base) => {
      const body = await (await fetch(`${base}/api/summary?since=0`)).json();
      expect(body).toMatchObject({ total: 2, unreviewed: 1, objects: { dog: 1, person: 1 } });
    }));

  it("404s a bad or unknown moment id", () =>
    withServer(async (base) => {
      expect((await fetch(`${base}/api/moments/..%2Fetc`)).status).toBe(404);
      expect((await fetch(`${base}/api/moments/r3`)).status).toBe(404);
    }));

  it("proxies a snapshot", () =>
    withServer(async (base) => {
      const r = await fetch(`${base}/api/moments/r1/snapshot.jpg`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("image/jpeg");
    }));

  it("marks moments reviewed and validates ids", () =>
    withServer(async (base, source) => {
      const post = (ids: unknown) =>
        fetch(`${base}/api/moments/reviewed`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }) });
      expect((await post(["r1"])).status).toBe(200);
      expect(source.reviewed).toEqual([["r1"]]);
      expect((await post(["../x"])).status).toBe(400);
    }));

  it("sends security headers on pages and the API", () =>
    withServer(async (base) => {
      for (const p of ["/healthz", "/api/cameras"]) {
        const r = await fetch(base + p);
        expect(r.headers.get("content-security-policy")).toContain("script-src 'self'");
        expect(r.headers.get("x-frame-options")).toBe("DENY");
        expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      }
    }));

  it("never exposes go2rtc's config API", () =>
    withServer(async (base) => {
      expect((await fetch(`${base}/go2rtc/api/config`)).status).toBe(404);
      expect((await fetch(`${base}/go2rtc/api/streams`)).status).toBe(404);
    }));

  it("attaches verdicts and leaves hushed moments out of the summary counts", async () => {
    const store = new VerdictStore(null);
    store.set("r1", { status: "hushed", checked: "dog", actual: "object_or_decoration", description: "A covered grill.", model: "m", at: Date.now() / 1000 });
    store.set("r2", { status: "failed", checked: "", actual: "", description: "x", model: "m", at: Date.now() / 1000 });
    await withServer(async (base) => {
      const { moments } = await (await fetch(`${base}/api/moments`)).json();
      const r1 = moments.find((m: { id: string }) => m.id === "r1");
      const r2 = moments.find((m: { id: string }) => m.id === "r2");
      expect(r1.verdict).toEqual({ status: "hushed", actual: "object_or_decoration", description: "A covered grill." });
      expect(r2.verdict).toBeUndefined(); // failed checks aren't shown
      const summary = await (await fetch(`${base}/api/summary?since=0`)).json();
      expect(summary).toMatchObject({ total: 2, hushed: 1, objects: { person: 1 } });
      // a chip's list is exactly what it counted
      const ids = async (label: string) =>
        ((await (await fetch(`${base}/api/moments?after=0&label=${label}`)).json()).moments as { id: string }[]).map((m) => m.id);
      expect(await ids("person")).toEqual(["r2"]);
      expect(await ids("hushed")).toEqual(["r1"]);
      expect(await ids("dog")).toEqual([]); // the only dog was hushed
    }, store);
  });
});

describe("health", () => {
  it("reports recording freshness per recorded camera", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-health-"));
    const t = new Date(Date.now() - 15_000);
    const p = (n: number) => String(n).padStart(2, "0");
    const hour = path.join(dir, "back_yard", t.toISOString().slice(0, 10), p(t.getUTCHours()));
    mkdirSync(hour, { recursive: true });
    writeFileSync(path.join(hour, `${p(t.getUTCMinutes())}-${p(t.getUTCSeconds())}.ts`), "x");
    const cfg = { ...config, recordingsDir: dir, cameras: config.cameras.map((c) => ({ ...c, record: { stream: c.id, days: 5, eventsOnly: false } })) };
    const { app } = createApp({ config: cfg, source: memorySource(moments) });
    const server = await listenLocal(app);
    try {
      const body = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/health`)).json();
      expect(body.cameras.back_yard.ok).toBe(1);
      expect(body.cameras.front_porch).toEqual({ ok: 0, newest_segment_age_s: null });
    } finally {
      server.close();
    }
  });
});

describe("zones", () => {
  it("reads and replaces a camera's zones, rejecting bad ones", async () => {
    const { ZoneStore } = await import("../src/zones.js");
    const zones = new ZoneStore(null);
    const { app } = createApp({ config, source: memorySource(moments), zones });
    const server = await listenLocal(app);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const put = (cam: string, body: unknown) =>
      fetch(`${base}/api/cameras/${cam}/zones`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const z = { id: "lawn", name: "Lawn", points: [[0.4, 0.4], [0.7, 0.4], [0.7, 0.7]], labels: ["person"], alert: true };
      expect((await put("back_yard", { zones: [z] })).status).toBe(200);
      expect(await (await fetch(`${base}/api/cameras/back_yard/zones`)).json()).toEqual({ zones: [{ ...z, kind: "zone", minSize: 0, dwellSeconds: 0, sensitivity: "normal" }] });
      expect(zones.alertZones("back_yard")).toEqual(["lawn"]);
      expect((await put("back_yard", { zones: [{ ...z, points: [[0, 0], [1, 1]] }] })).status).toBe(400);
      expect((await put("back_yard", { zones: [z, z] })).status).toBe(400);
      expect((await put("nope", { zones: [] })).status).toBe(404);
    } finally {
      server.close();
    }
  });
});

describe("ask", () => {
  const post = (base: string, body: unknown) =>
    fetch(`${base}/api/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("is off without an asker", () =>
    withServer(async (base) => {
      expect((await post(base, { question: "anyone here?" })).status).toBe(503);
    }));

  it("answers from the moment log", () => {
    let after = -1;
    const makeAsk = (moments: (after: number, cameras: Set<string>) => Promise<import("../src/moments.js").Moment[]>): AskFn => async (q, cams) => {
      const ms = await moments((after = 50), new Set(cams));
      return { answer: `${q} -> ${ms.length}`, moments: ms.slice(0, 1), considered: ms.length, since: 50 };
    };
    return withServer(
      async (base) => {
        const r = await post(base, { question: "  anyone here?  " });
        expect(r.status).toBe(200);
        const body = await r.json();
        expect(body.answer).toBe("anyone here? -> 2");
        expect(body.moments[0].id).toBe("r2");
        expect(after).toBe(50);
        expect((await post(base, { question: "x" })).status).toBe(400);
        expect((await post(base, {})).status).toBe(400);
      },
      undefined,
      makeAsk,
    );
  });

  it("says when the hourly limit is reached", () =>
    withServer(
      async (base) => {
        expect((await post(base, { question: "anyone here?" })).status).toBe(429);
      },
      undefined,
      () => async () => {
        throw new AskBusy("limit");
      },
    ));
});

describe("metrics", () => {
  it("serves Prometheus text", () =>
    withServer(async (base) => {
      const { metrics } = await import("../src/metrics.js");
      metrics.notifications.inc({ result: "sent" });
      const r = await fetch(`${base}/metrics`);
      expect(r.headers.get("content-type")).toContain("text/plain");
      const body = await r.text();
      expect(body).toContain("# TYPE porchlight_notifications_total counter");
      expect(body).toMatch(/porchlight_notifications_total\{result="sent"\} \d+/);
    }));
});

describe("security headers", () => {
  it("enforces the content policy and asks for reports", () =>
    withServer(async (base) => {
      const r = await fetch(`${base}/healthz`);
      expect(r.headers.get("content-security-policy")).toMatch(/script-src 'self'.*report-uri \/api\/csp-report/);
      expect(r.headers.get("content-security-policy-report-only")).toBeNull();
    }));

  it("logs a blocked resource but not Cloudflare's injected beacon", () =>
    withServer(async (base) => {
      const logged: string[] = [];
      const log = console.log;
      console.log = (m: string) => logged.push(m);
      try {
        const send = (uri: string) => fetch(`${base}/api/csp-report`, {
          method: "POST", headers: { "content-type": "application/csp-report" },
          body: JSON.stringify({ "csp-report": { "violated-directive": "script-src-elem", "blocked-uri": uri, "document-uri": `${base}/` } }),
        });
        expect((await send("https://static.cloudflareinsights.com/beacon.min.js/v1")).status).toBe(204);
        expect((await send("https://evil.example/x.js")).status).toBe(204);
      } finally {
        console.log = log;
      }
      expect(logged.filter((l) => l.startsWith("[csp]"))).toEqual([`[csp] script-src-elem blocked https://evil.example/x.js on ${base}/`]);
    }));
});

describe("proxy trust", () => {
  it("says once when X-Forwarded-For comes from a proxy auth.trustProxy doesn't trust (HTTP-17)", async () => {
    const proxied: Config = { ...config, auth: testAuth({ trustProxy: "10.9.9.9" }) };
    const { app } = createApp({ config: proxied, source: memorySource(moments) });
    const server = await listenLocal(app);
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await fetch(`${base}/healthz`);
      expect(warned).toEqual([]);
      for (let i = 0; i < 2; i++) await fetch(`${base}/healthz`, { headers: { "x-forwarded-for": "1.2.3.4" } });
      expect(warned.length).toBe(1);
      expect(warned[0]).toMatch(/doesn't trust/);
    } finally {
      console.warn = warn;
      server.close();
    }
  });
});

describe("faces", () => {
  const faceConfig: Config = { ...config, cameras: config.cameras.map((c) => ({ ...c, faces: c.id === "front_porch" })) };
  const named: unknown[] = [];
  const fake = {
    who: (tracks: string[]) => (tracks.includes("e2") ? ["Sam"] : []),
    of: async (tracks: string[]) => tracks.map((t) => ({ id: `${t}-00`, track: t, camera: "front_porch", t: 200, w: 60, example: null, person: null })),
    people: async () => [{ id: "p1", name: "Sam", ignore: false, faces: [] }],
    crop: async (id: string) => new Response(`jpeg ${id}`, { headers: { "content-type": "image/jpeg" } }),
    name: async (faces: string[], to: unknown) => (named.push({ faces, to }), { id: "p1", name: "Sam" }),
    delete: async (faces: string[]) => void named.push({ deleted: faces }),
  } as unknown as FaceService;

  async function withFaces(fn: (base: string) => Promise<void>) {
    const { app } = createApp({ config: faceConfig, source: memorySource(moments), faces: fake });
    const server = await listenLocal(app);
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      server.close();
    }
  }

  it("puts names in titles", () => {
    expect(titleWithNames("Person in Front porch", ["Sam"])).toBe("Sam in Front porch");
    expect(titleWithNames("Dog and person", ["Sam", "Alex"])).toBe("Dog and Sam and Alex");
    expect(titleWithNames("People", ["A", "B", "C"])).toBe("A, B and C");
    expect(titleWithNames("Car", [])).toBe("Car");
  });

  it("names the people in a moment on a face camera", () =>
    withFaces(async (base) => {
      const body = await (await fetch(`${base}/api/moments`)).json();
      const porch = body.moments.find((m: { id: string }) => m.id === "r2");
      expect(porch).toMatchObject({ who: ["Sam"], title: "Sam" });
      expect(body.moments.find((m: { id: string }) => m.id === "r1").who).toBeUndefined();
      const f = await (await fetch(`${base}/api/moments/r2/faces`)).json();
      expect(f.faces.map((x: { id: string }) => x.id)).toEqual(["e2-00"]);
      expect(f.people).toEqual([{ id: "p1", name: "Sam", ignore: false }]);
    }));

  it("gives non-admins only the people seen in the moment, never the whole named list (HTTP-10)", async () => {
    const { mkdtempSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { AuthStore } = await import("../src/auth.js");
    const auth = new AuthStore(path.join(mkdtempSync(path.join(os.tmpdir(), "porchlight-faces-auth-")), "auth.json"));
    const viewer = auth.addUser("jo", "Jo", false).user;
    const boss = auth.addUser("al", "Al", true).user;
    const two = {
      ...fake,
      of: async (tracks: string[]) => tracks.map((t) => ({ id: `${t}-00`, track: t, camera: "front_porch", t: 200, w: 60, example: null, person: "p1" })),
      people: async () => [{ id: "p1", name: "Sam", ignore: false, faces: [] }, { id: "p2", name: "Robin", ignore: false, faces: [] }],
    } as unknown as FaceService;
    const authed: Config = { ...faceConfig, auth: testAuth() };
    const { app } = createApp({ config: authed, source: memorySource(moments), auth, faces: two });
    const server = await listenLocal(app);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/moments/r2/faces`;
    const as = async (id: string) => (await (await fetch(url, { headers: { cookie: `porchlight_session=${auth.startSession(id, "t")}` } })).json()).people.map((p: { name: string }) => p.name);
    try {
      expect(await as(viewer.id)).toEqual(["Sam"]);
      expect(await as(boss.id)).toEqual(["Sam", "Robin"]);
    } finally {
      server.close();
    }
  });

  it("serves only the moment's own face close-ups", () =>
    withFaces(async (base) => {
      expect(await (await fetch(`${base}/api/moments/r2/faces/e2-00.jpg`)).text()).toBe("jpeg e2-00");
      expect((await fetch(`${base}/api/moments/r2/faces/e1-00.jpg`)).status).toBe(404); // another moment's track
    }));

  it("names faces", () =>
    withFaces(async (base) => {
      const r = await fetch(`${base}/api/faces/name`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ faces: ["e2-00"], name: "Sam" }) });
      expect(r.status).toBe(200);
      expect(named.at(-1)).toEqual({ faces: ["e2-00"], to: { name: "Sam", ignore: false } });
      const del = await fetch(`${base}/api/faces/delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ faces: ["e2-00", "e2-10"] }) });
      expect(del.status).toBe(200);
      expect(named.at(-1)).toEqual({ deleted: ["e2-00", "e2-10"] });
      const bad = await fetch(`${base}/api/faces/name`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ faces: ["../x"], name: "Sam" }) });
      expect(bad.status).toBe(400);
    }));
});

describe("go2rtc passthrough", () => {
  it("passes HLS playlists and segments by go2rtc's viewer id, and nothing else", () =>
    withServer(async (base) => {
      expect((await fetch(`${base}/go2rtc/api/hls/playlist.m3u8?id=bad!id`)).status).toBe(404);
      expect((await fetch(`${base}/go2rtc/api/hls/playlist.m3u8`)).status).toBe(404);
      expect((await fetch(`${base}/go2rtc/api/streams`)).status).toBe(404); // go2rtc's config API stays closed
      expect((await fetch(`${base}/go2rtc/api/hls/../streams?id=UQnQ9lLD`)).status).toBe(404);
      // a real id goes through to go2rtc (unreachable in tests: 502, not 404)
      expect((await fetch(`${base}/go2rtc/api/hls/playlist.m3u8?id=UQnQ9lLD`)).status).toBe(502);
      expect((await fetch(`${base}/go2rtc/api/hls/segment.m4s?id=UQnQ9lLD&n=12`)).status).toBe(502);
    }));
});

describe("go2rtc passthrough failures", () => {
  // 2026-10-19: an HLS segment that go2rtc cut off mid-body (there: the 15 s timeout) was an unhandled stream error that
  // took the whole app down. Now only that response ends.
  it("survives go2rtc dropping a segment halfway", async () => {
    const http = await import("node:http");
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "video/mp4", "content-length": "100000" });
      res.write(Buffer.alloc(1000));
      setTimeout(() => res.destroy(), 50);
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const { app } = createApp({ config: { ...config, go2rtcUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` }, source: memorySource(moments) });
    const server = await listenLocal(app);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const errors: unknown[] = [];
    const onErr = (e: unknown) => errors.push(e);
    process.on("uncaughtException", onErr);
    try {
      const r = await fetch(`${base}/go2rtc/api/hls/segment.m4s?id=UQnQ9lLD&n=3`);
      expect(r.status).toBe(200);
      await expect(r.arrayBuffer()).rejects.toThrow(); // the viewer's request ends early
      await new Promise((r) => setTimeout(r, 100));
      expect(errors).toEqual([]);
      expect((await fetch(`${base}/healthz`)).status).toBe(200); // still serving
    } finally {
      process.off("uncaughtException", onErr);
      server.close();
      upstream.close();
    }
  });
});

describe("snapshot frames", () => {
  it("passes only the fixed widths to go2rtc and shares one frame between quick repeats", async () => {
    const http = await import("node:http");
    const asked: string[] = [];
    const upstream = http.createServer((req, res) => {
      asked.push(req.url ?? "");
      res.writeHead(200, { "content-type": "image/jpeg" }).end(Buffer.from([0xff, 0xd8, asked.length]));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const { app } = createApp({ config: { ...config, go2rtcUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` }, source: memorySource(moments) });
    const server = await listenLocal(app);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const a = await fetch(`${base}/go2rtc/api/frame.jpeg?src=porch_cam&w=640`);
      expect(a.headers.get("content-type")).toBe("image/jpeg");
      const b = await fetch(`${base}/go2rtc/api/frame.jpeg?src=porch_cam&w=640`);
      expect(Buffer.from(await b.arrayBuffer())).toEqual(Buffer.from(await a.arrayBuffer())); // the same decode
      await fetch(`${base}/go2rtc/api/frame.jpeg?src=porch_cam&w=12345`); // not an allowed width: full size
      expect(asked).toEqual(["/api/frame.jpeg?src=porch_cam&w=640", "/api/frame.jpeg?src=porch_cam"]);
    } finally {
      server.close();
      upstream.close();
    }
  });

  it("forgets failed frames and expires old ones", async () => {
    let t = 0;
    const cache = new FrameCache(1_500, () => t);
    let loads = 0;
    const ok = () => (loads++, Promise.resolve(Buffer.from("x")));
    await cache.get("k", ok);
    await cache.get("k", ok);
    expect(loads).toBe(1);
    t = 2_000;
    await cache.get("k", ok);
    expect(loads).toBe(2);
    await cache.get("bad", () => (loads++, Promise.resolve(null)));
    await new Promise((r) => setTimeout(r, 0));
    await cache.get("bad", ok);
    expect(loads).toBe(4);
  });
});

describe("where am I", () => {
  it("answers away without a home check, and the home check's answer with one", async () => {
    const away = await listenLocal(createApp({ config, source: memorySource(moments) }).app);
    const home = await listenLocal(createApp({ config, source: memorySource(moments), home: { atHome: () => true } }).app);
    try {
      expect(await (await fetch(`http://127.0.0.1:${(away.address() as AddressInfo).port}/api/where`)).json()).toEqual({ home: false });
      expect(await (await fetch(`http://127.0.0.1:${(home.address() as AddressInfo).port}/api/where`)).json()).toEqual({ home: true });
    } finally {
      away.close();
      home.close();
    }
  });
});

describe("checkedMoments (presence's moments)", () => {
  it("the verifier's alertTracks never leave the server: not in /api/moments, nor in presence's moments", async () => {
    const withTracks = moments.map((m) => ({ ...m, alertTracks: { person: [{ track: m.eventIds[0], since: m.start, end: m.end }] } }));
    const made = createApp({ config, source: memorySource(withTracks), verdicts: new VerdictStore(null) });
    const server = await listenLocal(made.app);
    try {
      const body = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/moments?limit=50`)).json();
      expect(body.moments.length).toBeGreaterThan(0);
      expect(JSON.stringify(body)).not.toContain("alertTracks");
    } finally {
      server.close();
    }
    expect((await made.checkedMoments(0, 1000)).some((m) => "alertTracks" in m)).toBe(false);
  });

  it("carries the track Claude's verdict is about, so presence applies it to that track only", async () => {
    const verdicts = new VerdictStore(null);
    verdicts.set("r1", { status: "hushed", checked: "dog", actual: "object_or_decoration", description: "a toy", model: "x", at: 1, track: "e1" });
    const { checkedMoments } = createApp({ config, source: memorySource(moments), verdicts });
    const ms = await checkedMoments(0, 1000);
    expect(ms.find((m) => m.id === "r1")).toMatchObject({ verdict: { status: "hushed" }, verdictTrack: "e1" });
    expect(ms.find((m) => m.id === "r2")?.verdictTrack).toBeUndefined();
  });
});
