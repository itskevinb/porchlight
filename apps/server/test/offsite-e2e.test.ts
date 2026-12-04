import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CameraConfig, Config } from "../src/config.js";
import { render } from "../src/metrics.js";
import type { Moment } from "../src/moments.js";
import { ALERTS_ONLY, offsiteFromConfig, OffsiteStore } from "../src/offsite.js";
import { b2Authorize } from "../src/s3.js";
import { listenLocal } from "./listen.js";
import { memorySource, moment } from "./memory-source.js";

// Off-site copies end to end without B2: the real offsite.ts + s3.ts (SigV4, streaming PUT, DELETE = hide) and the
// real b2Authorize against a fake B2: an auth endpoint and an S3 endpoint that checks every signature on its own (the
// algorithm written out again here, not s3.ts's), keeps the objects, hides on DELETE like B2 and refuses names outside
// the key's prefix.

const NOW = 1_800_000_000;
const KEY_ID = "fake-key-id";
const SECRET = "fake-secret-for-the-fake-b2";
const BUCKET = "example-bucket";
const REGION = "us-west-004";
const EMPTY = createHash("sha256").update("").digest("hex");
const rec = { stream: "s", days: 5, eventsOnly: false };
const cameras = [
  { id: "back_yard", name: "Back yard", indoor: false, record: rec },
  { id: "front_porch", name: "Front porch", indoor: false, record: rec },
  { id: "kitchen", name: "Kitchen", indoor: true, record: rec },
] as CameraConfig[];

interface Obj {
  body: Buffer;
  meta: Record<string, string>;
  type: string;
  hidden: boolean;
}

/** A fake S3 endpoint with B2's behaviour for the two calls Porchlight makes. */
async function fakeS3() {
  const objects = new Map<string, Obj>();
  const log: { method: string; key: string; status: number }[] = [];
  const ctl = { failNext: 0, drop: false };
  const hmac = (k: Buffer | string, s: string) => createHmac("sha256", k).update(s).digest();
  const xml = (res: http.ServerResponse, status: number, code: string, msg: string) =>
    res.writeHead(status, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>${msg}</Message></Error>`);

  function verify(req: http.IncomingMessage, body: Buffer): string | null {
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,SignedHeaders=([a-z0-9;-]+),Signature=([0-9a-f]{64})$/.exec(String(req.headers.authorization ?? ""));
    if (!m) return "no SigV4 Authorization header";
    const [, keyId, day, region, signed, signature] = m;
    if (keyId !== KEY_ID) return "unknown key";
    if (region !== REGION) return "wrong region";
    const names = signed.split(";");
    for (const n of ["host", "x-amz-date", "x-amz-content-sha256"]) if (!names.includes(n)) return `${n} not signed`;
    const amzDate = String(req.headers["x-amz-date"]);
    if (amzDate.slice(0, 8) !== day) return "date and scope differ";
    const sha = String(req.headers["x-amz-content-sha256"]);
    if (sha !== createHash("sha256").update(body).digest("hex")) return "x-amz-content-sha256 isn't the body's";
    const canonical = [req.method, req.url!.split("?")[0], "", ...names.map((n) => `${n}:${String(req.headers[n] ?? "").trim().replace(/\s+/g, " ")}`), "", signed, sha].join("\n");
    const scope = `${day}/${region}/s3/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
    const key = hmac(hmac(hmac(hmac(`AWS4${SECRET}`, day), region), "s3"), "aws4_request");
    return createHmac("sha256", key).update(toSign).digest("hex") === signature ? null : "signature";
  }

  const server = await listenLocal(
    http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const [, bucket, ...rest] = req.url!.split("?")[0].split("/");
        const key = decodeURIComponent(rest.join("/"));
        const done = (status: number) => log.push({ method: req.method!, key, status });
        if (ctl.drop) return req.socket.destroy();
        if (ctl.failNext > 0) {
          ctl.failNext--;
          done(503);
          return xml(res, 503, "ServiceUnavailable", "c001 is too busy");
        }
        const bad = verify(req, body);
        if (bad) {
          done(403);
          return xml(res, 403, "SignatureDoesNotMatch", bad);
        }
        // The key is restricted to one bucket and the porchlight/ prefix, like the reference install's
        if (bucket !== BUCKET || !key.startsWith("porchlight/")) {
          done(401);
          return xml(res, 401, "Unauthorized", "not entitled");
        }
        if (req.method === "PUT") {
          if (Number(req.headers["content-length"]) !== body.length) return xml(res, 400, "IncompleteBody", "length");
          const meta = Object.fromEntries(Object.entries(req.headers).filter(([k]) => k.startsWith("x-amz-meta-")).map(([k, v]) => [k.slice(11), String(v)]));
          objects.set(key, { body, meta, type: String(req.headers["content-type"]), hidden: false });
          done(200);
          return res.writeHead(200, { etag: `"${createHash("md5").update(body).digest("hex")}"` }).end();
        }
        if (req.method === "DELETE") {
          if (body.length || req.headers["x-amz-content-sha256"] !== EMPTY) return xml(res, 400, "InvalidRequest", "body");
          const o = objects.get(key);
          if (o) o.hidden = true; // B2: a delete without a version id adds a hide marker; the bytes stay until the lifecycle purge
          done(204);
          return res.writeHead(204, { "x-amz-delete-marker": "true" }).end();
        }
        done(405);
        xml(res, 405, "MethodNotAllowed", String(req.method));
      });
    }),
  );
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, objects, log, ctl, close: () => (server.closeAllConnections(), server.close()) };
}

/** A fake b2_authorize_account: the key restricted to one bucket and prefix, writeFiles only. */
async function fakeAuth(s3Url: string) {
  let calls = 0;
  const server = await listenLocal(
    http.createServer((req, res) => {
      calls++;
      const ok = req.url === "/b2api/v3/b2_authorize_account" && req.headers.authorization === `Basic ${Buffer.from(`${KEY_ID}:${SECRET}`).toString("base64")}`;
      if (!ok) return res.writeHead(401, { "content-type": "application/json" }).end('{"status":401,"code":"unauthorized"}');
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          accountId: "acct",
          apiInfo: { storageApi: { s3ApiUrl: s3Url, apiUrl: "https://api004.example", allowed: { buckets: [{ id: "b1", name: BUCKET }], namePrefix: "porchlight/", capabilities: ["writeFiles"] } } },
        }),
      );
    }),
  );
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/b2api/v3/b2_authorize_account`;
  return { url, calls: () => calls, close: () => server.close() };
}

const cfg = (over: Partial<NonNullable<Config["offsite"]>> = {}): Config["offsite"] => ({ prefix: "porchlight/", keepDays: 30, region: REGION, important: ALERTS_ONLY, ...over });

const open: (() => void)[] = [];
afterEach(() => open.splice(0).forEach((f) => f()));

async function rig(moments: Moment[], o: { cfg?: Config["offsite"]; key?: string | null; keyId?: string | null; stateFile?: string; cams?: CameraConfig[] } = {}) {
  const s3 = await fakeS3();
  const auth = await fakeAuth(s3.url);
  open.push(s3.close, auth.close);
  const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-offsite-e2e-"));
  const stateFile = o.stateFile ?? path.join(dir, "offsite.json");
  let t = NOW;
  const logs: string[] = [];
  const cuts: [string, number, number][] = [];
  const start = () =>
    offsiteFromConfig({
      cfg: "cfg" in o ? o.cfg : cfg(),
      cameras: o.cams ?? cameras,
      keyId: o.keyId === undefined ? KEY_ID : o.keyId,
      key: o.key === undefined ? SECRET : o.key,
      source: memorySource(moments),
      store: () => new OffsiteStore(stateFile),
      // stands in for cutClip (ffmpeg over the recording): a distinct file per stretch
      clip: async (cam, s, e) => {
        cuts.push([cam.id, s, e]);
        const f = path.join(dir, `${cam.id}-${s}-${e}.mp4`);
        writeFileSync(f, `mp4 ${cam.id} ${s}..${e} `.repeat(200));
        return f;
      },
      timeZone: "America/New_York",
      authorize: (id, k) => b2Authorize(id, k, fetch, auth.url),
      now: () => t,
      log: (m) => logs.push(m),
      warn: (m) => logs.push(m),
    });
  return { s3, auth, logs, cuts, stateFile, start, later: (s: number) => (t += s), now: () => t };
}

describe("off-site copies end to end against a fake B2", () => {
  it("is inert without the key or the config: no network call at all, a log line, enabled 0", async () => {
    for (const [o, reason] of [
      [{ key: null, keyId: null }, "no OFFSITE_KEY_ID / OFFSITE_KEY credential"],
      [{ cfg: undefined }, "no offsite section in the config"],
      [{ cams: cameras.filter((c) => c.indoor) }, "no outdoor recorded camera"],
    ] as const) {
      const r = await rig([moment({ id: "a1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60 })], o);
      const s = await r.start();
      expect(s.offsite).toBeNull();
      expect(s.reason).toBe(reason);
      expect(s.status()).toMatchObject({ enabled: false, reason, pending: 0, copies: { moments: 0, parts: 0, bytes: 0 } });
      expect(r.logs).toContain(`off-site copies off (${reason})`);
      expect(r.auth.calls()).toBe(0);
      expect(r.s3.log).toEqual([]);
      expect(r.cuts).toEqual([]);
      expect(render()).toMatch(/^porchlight_offsite_enabled 0$/m);
      expect(render()).toMatch(/^porchlight_offsite_start_failed 0$/m); // off on purpose: PorchlightOffsiteStartFailed quiet
    }
  });

  // Review finding 19: set up but refused used to be silent (no metric, no alert)
  it("says start failed (PorchlightOffsiteStartFailed) for half a key, a refused key, an unreadable offsite.json, a key that can't write", async () => {
    const failed = () => render().match(/^porchlight_offsite_start_failed (\d+)$/m)?.[1];
    for (const [o, reason] of [
      [{ key: null }, "only half a key: no OFFSITE_KEY credential"],
      [{ keyId: null }, "only half a key: no OFFSITE_KEY_ID credential"],
    ] as const) {
      const r = await rig([], o);
      const s = await r.start();
      expect(s.reason).toBe(reason);
      expect(r.auth.calls()).toBe(0);
      expect(failed()).toBe("1");
    }

    const refused = await rig([], { key: "not-the-secret" });
    await expect(refused.start()).rejects.toThrow();
    expect(refused.auth.calls()).toBe(1);
    expect(failed()).toBe("1");
    expect(render()).toMatch(/^porchlight_offsite_enabled 0$/m);

    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-offsite-corrupt-"));
    const corrupt = path.join(dir, "offsite.json");
    writeFileSync(corrupt, "{not json");
    const bad = await rig([], { stateFile: corrupt });
    await expect(bad.start()).rejects.toThrow();
    expect(failed()).toBe("1");

    // the next try works (B2 back, the file fixed): back to 0
    writeFileSync(corrupt, "{}");
    const s = await bad.start();
    expect(s.offsite).not.toBeNull();
    expect(failed()).toBe("0");
    expect(render()).toMatch(/^porchlight_offsite_enabled 1$/m);
  });

  it("copies parts as they're recorded, catches up after downtime, and carries on across a restart", async () => {
    const visit = moment({ id: "visit", cameraId: "front_porch", start: NOW - 120, end: null, severity: "alert", title: "Person in Driveway" });
    const whileDown = moment({ id: "down", cameraId: "back_yard", start: NOW - 20 * 3600, end: NOW - 20 * 3600 + 40, severity: "alert", title: "Person" });
    const tooOld = moment({ id: "old", cameraId: "back_yard", start: NOW - 30 * 3600, end: NOW - 30 * 3600 + 40, severity: "alert" });
    const indoor = moment({ id: "k", cameraId: "kitchen", start: NOW - 300, end: NOW - 200, severity: "alert" });
    const r = await rig([visit, whileDown, tooOld, indoor]);
    const s = await r.start();
    expect(s.reason).toBeNull();
    expect(r.auth.calls()).toBe(1);
    expect(r.logs).toContain("off-site key: writeFiles, prefix porchlight/");
    expect(r.logs.some((l) => l.startsWith("off-site copies on for back_yard, front_porch (alerts) → example-bucket/porchlight/"))).toBe(true);
    expect(render()).toMatch(/^porchlight_offsite_enabled 1$/m);

    expect(await s.offsite!.tick()).toEqual({ uploaded: 1, pending: 1 }); // the day's catch-up; the visit's first part isn't closed yet
    r.later(15);
    expect(await s.offsite!.tick()).toEqual({ uploaded: 1, pending: 1 });
    const keys = [...r.s3.objects.keys()].sort();
    expect(keys).toEqual(["porchlight/back_yard/2027-01-14/07-00-00-person.mp4", "porchlight/front_porch/2027-01-15/02-58-00-person-in-driveway.mp4"]);
    const part1 = r.s3.objects.get(keys[1])!;
    expect(part1.body.toString()).toBe(readFileSync(path.join(path.dirname(r.stateFile), `front_porch-${NOW - 130}-${NOW - 10}.mp4`), "utf8"));
    expect(part1).toMatchObject({ type: "video/mp4", hidden: false, meta: { moment: "visit", camera: "front_porch", title: "Person in Driveway" } });
    expect(r.s3.log.every((x) => x.status === 200)).toBe(true); // every signature checked out
    expect(r.cuts.some(([, s0]) => s0 < NOW - 29 * 3600)).toBe(false); // older than the catch-up day: left alone
    expect(r.cuts.some(([cam]) => cam === "kitchen")).toBe(false);
    expect(s.status()).toMatchObject({ enabled: true, bucket: BUCKET, prefix: "porchlight/", pending: 1, copies: { moments: 2, parts: 2 } });

    // The app restarts mid-visit: offsite.json says what is already there; only the rest goes
    const again = await r.start();
    visit.end = NOW + 50;
    r.later(100);
    expect(await again.offsite!.tick()).toEqual({ uploaded: 1, pending: 0 });
    expect(r.s3.log.filter((x) => x.method === "PUT").map((x) => x.key)).toEqual([keys[0], keys[1], "porchlight/front_porch/2027-01-15/02-58-00-person-in-driveway-part2.mp4"]);
    expect(again.offsite!.of("visit")).toMatchObject({ parts: 2, done: true, until: visit.start + 30 * 86400 });
    expect(JSON.parse(readFileSync(r.stateFile, "utf8")).visit.parts).toHaveLength(2);
  });

  it("backs off when the bucket fails, counts the failures, then catches up", async () => {
    const r = await rig([
      moment({ id: "a1", cameraId: "back_yard", start: NOW - 300, end: NOW - 260, severity: "alert" }),
      moment({ id: "a2", cameraId: "front_porch", start: NOW - 200, end: NOW - 160, severity: "alert" }),
      moment({ id: "a3", cameraId: "front_porch", start: NOW - 100, end: NOW - 60, severity: "alert" }),
    ]);
    const s = (await r.start()).offsite!;
    r.s3.ctl.failNext = 5;
    expect(await s.tick()).toEqual({ uploaded: 0, pending: 3 });
    expect(r.s3.log.map((x) => x.status)).toEqual([503, 503]); // two failures in a row: the rest wait for the next pass
    expect(s.status()).toMatchObject({ failuresLastHour: 2, lastError: "S3 503 ServiceUnavailable: c001 is too busy", lastSuccess: null });
    r.later(30);
    await s.tick(); // a1, a2 wait out their minute; a3 tries and fails
    expect(r.s3.log).toHaveLength(3);
    r.later(31);
    await s.tick(); // a1, a2 again: still failing (5 in all), a3 still waiting
    r.s3.ctl.drop = true; // the connection dies mid-request
    r.later(300);
    await s.tick();
    expect(s.status().lastError).toMatch(/socket hang up|ECONNRESET|cut off/);
    r.s3.ctl.drop = false;
    r.later(900);
    expect((await s.tick()).uploaded).toBe(3);
    expect([...r.s3.objects.keys()]).toHaveLength(3);
    expect(s.status()).toMatchObject({ pending: 0, lastError: null, lastSuccess: r.now(), copies: { moments: 3, parts: 3 } });
  });

  it("hides copies after keepDays with a signed DELETE (a B2 hide), and says so", async () => {
    const r = await rig([moment({ id: "a1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert" })]);
    const s = (await r.start()).offsite!;
    await s.tick();
    const [key] = r.s3.objects.keys();
    r.later(29 * 86400);
    await s.tick();
    expect(r.s3.objects.get(key)!.hidden).toBe(false);
    r.later(86400 + 60);
    await s.tick();
    expect(r.s3.log.at(-1)).toEqual({ method: "DELETE", key, status: 204 });
    expect(r.s3.objects.get(key)!.hidden).toBe(true);
    expect(s.status().copies).toEqual({ moments: 0, parts: 0, bytes: 0 });
    expect(s.of("a1")).toBeUndefined();
  });

  it("a key B2 refuses doesn't start copies (index.ts tries again every 10 minutes)", async () => {
    const r = await rig([moment({ id: "a1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert" })], { key: "not-the-secret" });
    await expect(r.start()).rejects.toThrow("B2 authorize answered 401");
    expect(r.auth.calls()).toBe(1);
    expect(r.s3.log).toEqual([]);
  });

  it("with endpoint and bucket in the config it skips b2_authorize_account; a bad signature fails as SignatureDoesNotMatch", async () => {
    const s3 = await fakeS3();
    open.push(s3.close);
    const r = await rig([moment({ id: "a1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert" })], { cfg: cfg({ endpoint: s3.url, bucket: BUCKET }), key: "not-the-secret" });
    const s = (await r.start()).offsite!;
    expect(r.auth.calls()).toBe(0);
    await s.tick();
    expect(s3.log).toEqual([{ method: "PUT", key: expect.stringMatching(/^porchlight\/back_yard\//), status: 403 }]);
    expect(s.status().lastError).toBe("S3 403 SignatureDoesNotMatch: signature");
  });

  it("refuses a key that can't write files", async () => {
    const r = await rig([]);
    const s = await offsiteFromConfig({
      cfg: cfg(),
      cameras,
      keyId: KEY_ID,
      key: SECRET,
      source: memorySource([]),
      store: () => new OffsiteStore(null),
      clip: async () => null,
      timeZone: "UTC",
      authorize: async () => ({ endpoint: r.s3.url, region: null, bucket: BUCKET, namePrefix: null, capabilities: ["listBuckets", "readFiles", "deleteFiles"] }),
      log: (m) => r.logs.push(m),
      warn: (m) => r.logs.push(m),
    });
    expect(s.reason).toBe("the key can't write files: give it writeFiles");
    expect(render()).toMatch(/^porchlight_offsite_start_failed 1$/m);
    expect(r.logs.some((l) => l.startsWith("WARNING: the off-site key can deleteFiles"))).toBe(true);
  });
});
