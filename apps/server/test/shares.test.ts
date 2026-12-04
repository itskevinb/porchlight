import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { aboutBuild, PUBLIC_SOURCE } from "../src/about.js";
import { createApp } from "../src/app.js";
import type { AuditEntry } from "../src/audit.js";
import { AuthStore } from "../src/auth.js";
import type { Config } from "../src/config.js";
import { parseConfig } from "../src/config.js";
import { DeletedStore } from "../src/deleted.js";
import { CSP } from "../src/headers.js";
import { page, ShareStore } from "../src/shares.js";
import { listenLocal } from "./listen.js";
import { memorySource, moment } from "./memory-source.js";

const ORIGIN = "https://porch.example";
const NOW = 1_795_000_000;

function setup(o: { shares?: boolean; publicUrl?: boolean; faces?: boolean } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-shares-"));
  const mp4 = path.join(dir, "clip.mp4");
  writeFileSync(mp4, Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256)));
  const config = {
    port: 0, go2rtcUrl: "http://g.invalid", webDir: "/nonexistent", stateDir: dir, recordingsDir: dir, detectDir: dir, soundDir: dir, aimDir: dir,
    momentGapSeconds: 30, csp: "enforce",
    claude: { model: "m", maxPerHour: 0, waitSeconds: 0, thinking: "adaptive" },
    ask: { model: "m", days: 7, maxLines: 100, maxPerHour: 0, timeZone: "America/New_York" },
    cameras: [
      { id: "back_yard", name: "Back yard", live: { tile: "a", full: "a" }, indoor: false, faces: !!o.faces, describe: false, alerts: { labels: ["person"] }, onlyInZones: [] },
      { id: "kitchen", name: "Kitchen", live: { tile: "k", full: "k" }, indoor: true, describe: false, alerts: { labels: ["person"] }, onlyInZones: [] },
    ],
    auth: { rpId: "porch.example", origins: [ORIGIN], publicUrl: o.publicUrl === false ? undefined : ORIGIN, trustProxy: "loopback", cookie: "porchlight_session", peers: [], apps: [] },
    ...(o.shares === false ? {} : { shares: { enabled: true } }),
  } as unknown as Config;
  const moments = [
    moment({ id: "m1", cameraId: "back_yard", start: NOW - 600, end: NOW - 590, title: "Person at the gate" }),
    moment({ id: "m2", cameraId: "back_yard", start: NOW - 300, end: NOW - 290, title: "Other moment" }),
    moment({ id: "live1", cameraId: "back_yard", start: NOW - 5, end: null }),
    moment({ id: "k1", cameraId: "kitchen", start: NOW - 400, end: NOW - 390 }),
  ];
  const source = memorySource(moments);
  const served: string[] = [];
  source.media = async (m, kind) => {
    served.push(`${m.id}:${kind}`);
    return kind === "clip" ? { file: mp4 } : { response: new Response("jpeg-bytes", { headers: { "content-type": "image/jpeg" } }) };
  };
  const auth = new AuthStore(path.join(dir, "auth.json"));
  const avery = auth.addUser("alex", "Alex", true).user;
  const sam = auth.addUser("sam", "Sam", false).user;
  const adminCookie = `porchlight_session=${auth.startSession(avery.id, "t")}`;
  const viewerCookie = `porchlight_session=${auth.startSession(sam.id, "t")}`;
  let clock = NOW;
  const store = new ShareStore(path.join(dir, "shares.json"), () => clock);
  const audits: AuditEntry[] = [];
  const deleted = new DeletedStore(path.join(dir, "deleted.json"));
  const { app } = createApp({
    config,
    source,
    auth,
    shares: { store, audit: (e) => audits.push(e) },
    ...(o.faces ? { faces: { who: () => ["Robin"] } as unknown as Parameters<typeof createApp>[0]["faces"] } : {}),
    deletes: { store: deleted, erase: () => {} },
  });
  return { dir, app, store, audits, served, adminCookie, viewerCookie, averyId: avery.id, tick: (s: number) => (clock += s) };
}

const servers: http.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function start(app: ReturnType<typeof setup>["app"]) {
  const server = await listenLocal(app);
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const post = (base: string, cookie: string, body: unknown, origin = ORIGIN) =>
  fetch(`${base}/api/shares`, { method: "POST", headers: { "content-type": "application/json", cookie, origin }, body: JSON.stringify(body) });

/** A request with the path exactly as written (fetch would normalise /s/../api). */
function raw(base: string, p: string): Promise<{ status: number; body: string }> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path: p, method: "GET" }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

const tokenOf = (url: string) => new URL(url).pathname.split("/")[2];

describe("share a clip", () => {
  it("is off by default: no routes and features says so", async () => {
    const t = setup({ shares: false });
    const base = await start(t.app);
    const f = await (await fetch(`${base}/api/features`, { headers: { cookie: t.adminCookie } })).json();
    expect(f.shares).toBe(false);
    expect((await post(base, t.adminCookie, { momentId: "m1", kind: "clip" })).status).toBe(404);
    expect((await raw(base, "/s/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")).status).not.toBe(200);
  });

  it("admins make a link (default 24 h); the token is shown once and only its hash is kept", async () => {
    const t = setup();
    const base = await start(t.app);
    expect((await (await fetch(`${base}/api/features`, { headers: { cookie: t.adminCookie } })).json()).shares).toBe(true);
    const r = await post(base, t.adminCookie, { momentId: "m1", kind: "clip" });
    expect(r.status).toBe(201);
    const { share, url } = await r.json();
    expect(url).toMatch(/^https:\/\/porch\.example\/s\/[A-Za-z0-9_-]{32}$/);
    expect(share).toMatchObject({ momentId: "m1", camera: "back_yard", kind: "clip", title: "Person at the gate", created: NOW, expires: NOW + 86400, createdBy: { id: t.averyId, name: "alex" }, revoked: null, views: 0, lastViewed: null });
    expect(share.tokenHash).toBeUndefined();
    const token = tokenOf(url);
    const file = readFileSync(path.join(t.dir, "shares.json"), "utf8");
    expect(file).not.toContain(token);
    expect(JSON.stringify(t.audits)).not.toContain(token);
    expect(t.audits).toEqual([expect.objectContaining({ kind: "share_created", shareId: share.id, momentId: "m1", camera: "back_yard", user: { id: t.averyId, name: "alex" } })]);

    const h = await post(base, t.adminCookie, { momentId: "m2", kind: "snapshot", hours: 168 });
    expect((await h.json()).share.expires).toBe(NOW + 168 * 3600);
    expect((await post(base, t.adminCookie, { momentId: "m2", kind: "snapshot", hours: 2 })).status).toBe(400);
    expect((await post(base, t.adminCookie, { momentId: "m2", kind: "thumb" })).status).toBe(400);
    expect((await post(base, t.adminCookie, { momentId: "nope", kind: "clip" })).status).toBe(404);
  });

  it("only admins, only from our own pages", async () => {
    const t = setup();
    const base = await start(t.app);
    expect((await post(base, t.viewerCookie, { momentId: "m1", kind: "clip" })).status).toBe(403);
    expect((await fetch(`${base}/api/shares`, { headers: { cookie: t.viewerCookie } })).status).toBe(403);
    expect((await fetch(`${base}/api/shares/x`, { method: "DELETE", headers: { cookie: t.viewerCookie, origin: ORIGIN } })).status).toBe(403);
    expect((await post(base, t.adminCookie, { momentId: "m1", kind: "clip" }, "https://evil.example")).status).toBe(403);
    expect((await fetch(`${base}/api/shares`)).status).toBe(401);
    expect(t.audits).toEqual([]);
  });

  it("refuses indoor cameras, moments still happening, and an install without a public address", async () => {
    const t = setup();
    const base = await start(t.app);
    const indoor = await post(base, t.adminCookie, { momentId: "k1", kind: "snapshot" });
    expect(indoor.status).toBe(400);
    expect((await indoor.json()).error).toMatch(/Indoor cameras can't be shared/);
    const live = await post(base, t.adminCookie, { momentId: "live1", kind: "clip" });
    expect(live.status).toBe(400);
    expect((await live.json()).error).toMatch(/still happening/);
    expect(t.store.list()).toEqual([]);

    const n = setup({ publicUrl: false });
    const nb = await start(n.app);
    const r = await post(nb, n.adminCookie, { momentId: "m1", kind: "clip" });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/public address/);
  });

  it("the link opens without an account: a page with no script and no other moment, and the MP4 with byte ranges", async () => {
    const t = setup();
    const base = await start(t.app);
    const { url, share } = await (await post(base, t.adminCookie, { momentId: "m1", kind: "clip" })).json();
    const token = tokenOf(url);
    const p = await fetch(`${base}/s/${token}`);
    expect(p.status).toBe(200);
    expect(p.headers.get("content-type")).toMatch(/text\/html/);
    expect(p.headers.get("referrer-policy")).toBe("no-referrer");
    expect(p.headers.get("x-robots-tag")).toMatch(/noindex/);
    expect(p.headers.get("cache-control")).toMatch(/no-store/);
    expect(p.headers.get("content-security-policy")).toContain("script-src 'self'");
    const html = await p.text();
    expect(html).toContain("Person at the gate");
    expect(html).toContain(`<video src="/s/${token}/media"`);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain("/api/");
    // the page carries its own token (random base64url, which can contain "k1"): take it out before looking for ids
    const rest = html.split(token).join("");
    for (const id of ["m1", "m2", "k1", "live1", share.id]) expect(rest).not.toContain(id);
    expect(html).toContain('name="robots" content="noindex');

    const full = await fetch(`${base}/s/${token}/media`);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("video/mp4");
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect((await full.arrayBuffer()).byteLength).toBe(1000);
    const part = await fetch(`${base}/s/${token}/media`, { headers: { range: "bytes=10-19" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 10-19/1000");
    expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    expect(t.served).toContain("m1:clip"); // the moment page's own media path

    // the page view counts and is audited, without the token
    const listed = (await (await fetch(`${base}/api/shares`, { headers: { cookie: t.adminCookie } })).json()).shares;
    expect(listed[0]).toMatchObject({ id: share.id, views: 1, lastViewed: NOW });
    const viewed = t.audits.find((a) => a.kind === "share_viewed");
    expect(viewed).toMatchObject({ shareId: share.id, momentId: "m1", camera: "back_yard", user: null });
    expect(JSON.stringify(t.audits)).not.toContain(token);
  });

  it("a snapshot link serves the JPEG", async () => {
    const t = setup();
    const base = await start(t.app);
    const { url } = await (await post(base, t.adminCookie, { momentId: "m2", kind: "snapshot" })).json();
    const html = await (await fetch(url.replace(ORIGIN, base))).text();
    expect(html).toContain(`<img src="/s/${tokenOf(url)}/media"`);
    const r = await fetch(`${base}/s/${tokenOf(url)}/media`);
    expect(r.headers.get("content-type")).toBe("image/jpeg");
    expect(await r.text()).toBe("jpeg-bytes");
    expect(t.served).toEqual(["m2:snapshot"]);
  });

  it("unknown, expired and revoked all 404; revoking works at once", async () => {
    const t = setup();
    const base = await start(t.app);
    const a = await (await post(base, t.adminCookie, { momentId: "m1", kind: "clip", hours: 1 })).json();
    const b = await (await post(base, t.adminCookie, { momentId: "m2", kind: "clip" })).json();
    expect((await fetch(`${base}/s/${"A".repeat(32)}`)).status).toBe(404);
    expect((await fetch(`${base}/s/${tokenOf(b.url)}/media`)).status).toBe(200);

    const del = await fetch(`${base}/api/shares/${b.share.id}`, { method: "DELETE", headers: { cookie: t.adminCookie, origin: ORIGIN } });
    expect(await del.json()).toEqual({ ok: true });
    expect((await fetch(`${base}/s/${tokenOf(b.url)}`)).status).toBe(404);
    expect((await fetch(`${base}/s/${tokenOf(b.url)}/media`)).status).toBe(404);
    expect(t.audits.filter((x) => x.kind === "share_revoked")).toEqual([expect.objectContaining({ shareId: b.share.id, user: { id: t.averyId, name: "alex" } })]);
    expect((await fetch(`${base}/api/shares/nope`, { method: "DELETE", headers: { cookie: t.adminCookie, origin: ORIGIN } })).status).toBe(404);

    expect((await fetch(`${base}/s/${tokenOf(a.url)}`)).status).toBe(200);
    t.tick(3601);
    expect((await fetch(`${base}/s/${tokenOf(a.url)}`)).status).toBe(404);
    expect((await fetch(`${base}/s/${tokenOf(a.url)}/media`)).status).toBe(404);

    // listed: nothing active, both kept as recent; gone 30 days after
    const list = (await (await fetch(`${base}/api/shares`, { headers: { cookie: t.adminCookie } })).json()).shares;
    expect(list.map((s: { id: string }) => s.id).sort()).toEqual([a.share.id, b.share.id].sort());
    t.tick(31 * 86400);
    expect((await (await fetch(`${base}/api/shares`, { headers: { cookie: t.adminCookie } })).json()).shares).toEqual([]);
  });

  it("lists active first, then recent", async () => {
    const t = setup();
    const base = await start(t.app);
    const old = await (await post(base, t.adminCookie, { momentId: "m1", kind: "clip" })).json();
    t.tick(10);
    const mid = await (await post(base, t.adminCookie, { momentId: "m2", kind: "clip" })).json();
    t.tick(10);
    const top = await (await post(base, t.adminCookie, { momentId: "m2", kind: "snapshot" })).json();
    await fetch(`${base}/api/shares/${top.share.id}`, { method: "DELETE", headers: { cookie: t.adminCookie, origin: ORIGIN } });
    const ids = (await (await fetch(`${base}/api/shares`, { headers: { cookie: t.adminCookie } })).json()).shares.map((s: { id: string }) => s.id);
    expect(ids).toEqual([mid.share.id, old.share.id, top.share.id]);
  });

  it("nothing else is reachable under /s/", async () => {
    const t = setup();
    const base = await start(t.app);
    const { url } = await (await post(base, t.adminCookie, { momentId: "m1", kind: "clip" })).json();
    const token = tokenOf(url);
    for (const p of ["/s", "/s/", "/s/../api/moments", `/s/${token}/../`, `/s/${token}/`, `/s/${token}/media/x`, `/s/${token}/..%2f..%2fapi%2fmoments`, "/s/%2e%2e/api/moments", `/s/${token}/thumb`, `/s/${token.toLowerCase()}x`]) {
      const r = await raw(base, p);
      expect(r.status, p).toBe(404);
      expect(r.body, p).not.toContain("moments");
    }
  });

  it("misses are rate limited per address (429), and the limit holds a good link too", async () => {
    const t = setup();
    const base = await start(t.app);
    const { url } = await (await post(base, t.adminCookie, { momentId: "m1", kind: "clip" })).json();
    for (let i = 0; i < 20; i++) expect((await fetch(`${base}/s/${"B".repeat(31)}${i % 10}`)).status).toBe(404);
    expect((await fetch(`${base}/s/${"C".repeat(32)}`)).status).toBe(429);
    expect((await fetch(`${base}/s/${tokenOf(url)}`)).status).toBe(429);
  });

  it("deleting a moment revokes its links", async () => {
    const t = setup();
    const base = await start(t.app);
    const { url, share } = await (await post(base, t.adminCookie, { momentId: "m1", kind: "clip" })).json();
    const other = await (await post(base, t.adminCookie, { momentId: "m2", kind: "clip" })).json();
    const d = await fetch(`${base}/api/moments/delete`, { method: "POST", headers: { "content-type": "application/json", cookie: t.adminCookie, origin: ORIGIN }, body: JSON.stringify({ ids: ["m1"] }) });
    expect((await d.json()).deleted).toEqual(["m1"]);
    expect((await fetch(`${base}/s/${tokenOf(url)}`)).status).toBe(404);
    expect((await fetch(`${base}/s/${tokenOf(other.url)}`)).status).toBe(200);
    expect(t.store.get(share.id)?.revoked).toBe(NOW);
    expect(t.audits.find((a) => a.kind === "share_revoked")).toMatchObject({ shareId: share.id, detail: "moment deleted" });
  });

  it("a camera made indoor after sharing stops its links", async () => {
    const t = setup();
    const { url } = await (await post(await start(t.app), t.adminCookie, { momentId: "m1", kind: "clip" })).json();
    // the store survives a restart; the new config says the camera is indoor
    const store = new ShareStore(path.join(t.dir, "shares.json"), () => NOW);
    const { app } = createApp({
      config: parseConfig({ cameras: [{ id: "back_yard", name: "Back yard", live: { tile: "a", full: "a" }, indoor: true }], shares: { enabled: true } }),
      source: memorySource([moment({ id: "m1", cameraId: "back_yard", start: NOW - 600, end: NOW - 590 })]),
      shares: { store },
    });
    const b2 = await start(app);
    expect((await fetch(`${b2}/s/${tokenOf(url)}`)).status).toBe(404);
    expect((await fetch(`${b2}/s/${tokenOf(url)}/media`)).status).toBe(404);
  });

  it("the page needs nothing the app's CSP blocks: inline style only, no script, media from here", () => {
    const html = page({ token: "T".repeat(32), kind: "clip", title: `<b>"x"</b>`, camera: "Back yard", at: NOW, expires: NOW + 3600, timeZone: "America/New_York", build: aboutBuild({}) });
    expect(CSP).toContain("style-src 'self' 'unsafe-inline'");
    expect(CSP).toContain("media-src 'self'");
    // The only outside address is the source-code link (next test).
    expect(html.replace(`<a href="${PUBLIC_SOURCE}" rel="noopener noreferrer">`, "")).not.toMatch(/<script|\son[a-z]+=|javascript:|https?:\/\//i);
    expect(html).toContain("&lt;b&gt;&quot;x&quot;&lt;/b&gt;");
  });

  it("links the source code of the running build (AGPL-3.0 section 13: whoever opens a link uses Porchlight)", () => {
    const p = { token: "T".repeat(32), kind: "snapshot" as const, title: "Person", camera: "Back yard", at: NOW, expires: NOW + 3600 };
    // A release image: its exact tree and tag.
    const release = page({ ...p, build: aboutBuild({ PORCHLIGHT_VERSION: "v0.2.0", PORCHLIGHT_SOURCE_URL: `${PUBLIC_SOURCE}/tree/0123abc` }) });
    expect(release).toContain(`<a href="${PUBLIC_SOURCE}/tree/0123abc" rel="noopener noreferrer">Source code</a>`);
    expect(release).toContain("Porchlight v0.2.0 is free software under the GNU AGPL v3");
    // Any other build: the public repository, no version.
    const local = page({ ...p, build: aboutBuild({}) });
    expect(local).toContain(`<a href="${PUBLIC_SOURCE}" rel="noopener noreferrer">Source code</a>`);
    // noreferrer as well as the Referrer-Policy header: behind a proxy that drops the header, the share token in the
    // page's address must still never reach the source host.
    expect(local.match(/<a [^>]*>Source code<\/a>/)![0]).toMatch(/rel="[^"]*\bnoreferrer\b/);
    expect(local).toContain("Porchlight is free software");
    // Escaped, and never anything but http(s).
    expect(page({ ...p, build: aboutBuild({ PORCHLIGHT_SOURCE_URL: "javascript:alert(1)" }) })).toContain(`href="${PUBLIC_SOURCE}"`);
    expect(page({ ...p, build: aboutBuild({ PORCHLIGHT_SOURCE_URL: 'https://example.com/a"b<c' }) })).toContain('href="https://example.com/a%22b%3Cc"');
  });
});

describe("shared links never name anyone (review 2026-12)", () => {
  it("the page shows the detector's title, not the one faces put names in", async () => {
    const t = setup({ faces: true });
    const base = await start(t.app);
    const { url } = await (await post(base, t.adminCookie, { momentId: "m1", kind: "snapshot", hours: 1 })).json();
    const html = await (await fetch(base + new URL(url).pathname)).text();
    expect(html).toContain("Person at the gate");
    expect(html).not.toContain("Robin");
  });
});
