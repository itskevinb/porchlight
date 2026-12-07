import { beforeAll, describe, expect, it } from "vitest";
import { listenLocal } from "./listen.js";
import express from "express";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  Added,
  AddedStore,
  applyEdit,
  editOf,
  cameraSetupRoutes,
  cleanUrl,
  go2rtcYaml,
  hostOf,
  merge,
  normHost,
  probeError,
  slug,
  toCamera,
  withLogin,
  yamlStreams,
  type ProbeResult,
} from "../src/camerasetup.js";
import { claudeMaySee, parseConfig } from "../src/config.js";

// The real config file: edits are checked against the cameras they'll actually change.
// The reference install's own config: private, so it isn't in the Docker build or the public tree; tests that need it skip there.
// The config-file camera tests run on a neutral four-camera house (fixtures/house-config.json, public) and, in the
// private repo, on the real config/porchlight.json too (test-all.test.ts fails there if it goes missing).
const REAL_CONFIG = path.join(__dirname, "../../../config/porchlight.json");
const FIXTURE = path.join(__dirname, "fixtures/house-config.json");
const CONFIG_FILES = [FIXTURE, REAL_CONFIG].filter((f) => existsSync(f)).map((f) => [path.relative(path.join(__dirname, "../../.."), f), f]);
const load = (f: string) => {
  const { _comment: _c, ...cfg } = JSON.parse(readFileSync(f, "utf8"));
  return cfg;
};
let realConfig = load(FIXTURE); // set per config by the suites below
const rawCam = (id: string) => structuredClone(realConfig.cameras.find((c: { id: string }) => c.id === id));
// The camera without glass / bark settings, for tests about everything else (the private config listens on the porch).
const unheard = (id: string) => {
  const { sounds: _s, ...cam } = rawCam(id);
  const labels = (cam.notify?.labels ?? []).filter((l: string) => l !== "glass_break" && l !== "dog_bark");
  return labels.length ? { ...cam, notify: { ...cam.notify, labels } } : (({ notify: _n, ...rest }) => rest)(cam);
};
const camOf = (raw: unknown) => parseConfig({ ...realConfig, cameras: [raw] }).cameras[0];

const garage = (over: Partial<Added> = {}): Added =>
  Added.parse({
    id: "garage",
    name: "Garage",
    indoor: false,
    note: "the driveway",
    brand: "dahua",
    main: "rtsp://192.0.2.50:554/cam/realmonitor?channel=1&subtype=0",
    sub: "rtsp://192.0.2.50:554/cam/realmonitor?channel=1&subtype=1",
    user: "admin",
    record: { mode: "continuous", days: 5, from: "sub" },
    detect: { on: true, labels: ["person", "car", "dog"] },
    describe: true,
    notify: ["person"],
    created: 1,
    updated: 1,
    ...over,
  });

const baseYaml = `api:
  listen: ":1984"
streams:
  # comment
  yard_cam:
    - rtsp://admin:\${YARD_CAM_PASS}@192.0.2.81:554/x
  yard_cam_mjpeg:
    - ffmpeg:yard_cam_sub#video=mjpeg
log:
  level: info
`;

describe("stream addresses", () => {
  it("keeps host, port, path and query; drops nothing else", () => {
    expect(cleanUrl(" rtsp://10.0.0.5:554/cam/realmonitor?channel=1&subtype=0 ")).toBe("rtsp://10.0.0.5:554/cam/realmonitor?channel=1&subtype=0");
    expect(cleanUrl("rtsps://nvr.lan:7441/abcDEF")).toBe("rtsps://nvr.lan:7441/abcDEF");
    expect(cleanUrl("rtsp://cam.lan")).toBe("rtsp://cam.lan");
  });
  it("refuses other schemes and anything go2rtc or YAML would read as syntax", () => {
    expect(() => cleanUrl("exec:ffmpeg -i x")).toThrow();
    expect(() => cleanUrl("ffmpeg:yard_cam")).toThrow();
    expect(() => cleanUrl("http://10.0.0.5/snap.jpg")).toThrow(/rtsp/);
    expect(() => cleanUrl("rtsp://10.0.0.5/a#video=copy")).toThrow(/#/);
    expect(cleanUrl('rtsp://10.0.0.5/a"b c')).toBe("rtsp://10.0.0.5/a%22b%20c"); // URL encodes them
    expect(() => cleanUrl("rtsp://10.0.0.5/${X}")).toThrow();
  });
  it("puts a percent-encoded login in for ffprobe", () => {
    expect(withLogin("rtsp://h:554/p", "ad min", "p@ss:#/w")).toBe("rtsp://ad%20min:p%40ss%3A%23%2Fw@h:554/p");
    expect(withLogin("rtsp://h/p", "", "x")).toBe("rtsp://h/p");
  });
  it("spells every form of one address the same way (rule 1's host check, SEC-12)", () => {
    for (const h of ["192.0.2.82", "0xc0000252", "3221226066", "192.0.594", "[::ffff:192.0.2.82]", "::ffff:c000:252"]) expect(normHost(h), h).toBe("192.0.2.82");
    expect(normHost("Cam.LAN.")).toBe("cam.lan");
    expect(normHost("[FE80::0:1]")).toBe("fe80::1");
    expect(hostOf("rtsp://user:pw@0xC0000252:8554/live0")).toBe("192.0.2.82");
  });
  it("words ffprobe failures plainly", () => {
    expect(probeError("method DESCRIBE failed: 401 Unauthorized")).toMatch(/password/);
    expect(probeError("Connection refused")).toMatch(/refused/);
    expect(probeError("", true)).toMatch(/No answer/);
    // never the login ffprobe put in front of its error (DEPLOY-13)
    const e = probeError("rtsp://admin:hunter2@192.0.2.50:554/live: Invalid data found when processing input");
    expect(e).not.toMatch(/hunter2|admin/);
    expect(e).toContain("rtsp://***@192.0.2.50:554/live");
  });
});

describe("camera config", () => {
  it("maps an added camera to the config shape", () => {
    const c = toCamera(garage());
    expect(c.live).toEqual({ tile: "garage_sub", full: "garage" });
    expect(c.record).toEqual({ stream: "garage_sub", days: 5, eventsOnly: false });
    expect(c.detect).toMatchObject({ stream: "garage_sub", labels: ["person", "car", "dog"], maxFps: 3 });
    expect(c.alerts.labels).toEqual(["person", "car"]);
    expect(c.notify).toEqual({ labels: ["person"] });
    expect(c.describe).toBe(true);
    expect(c.deliveries).toBe(false);
    expect(toCamera(garage({ deliveries: true })).deliveries).toBe(true);
    expect(toCamera(garage({ deliveries: true, record: { mode: "off", days: 5, from: "main" } })).deliveries).toBe(false); // needs recordings
    expect(toCamera(garage({ deliveries: true, indoor: true })).deliveries).toBe(false);
    expect(c.faces).toBe(false);
    expect(toCamera(garage({ faces: true })).faces).toBe(true);
    expect(toCamera(garage({ faces: true, indoor: true })).faces).toBe(true); // runs in the house: indoor is fine
    expect(toCamera(garage({ faces: true, record: { mode: "off", days: 5, from: "main" } })).faces).toBe(false); // needs recordings
    expect(toCamera(garage({ faces: true, detect: { on: false, labels: ["person"] } })).faces).toBe(false);
  });
  it("never sends an indoor camera to Claude and records events only when asked", () => {
    const c = toCamera(garage({ indoor: true, sub: null, record: { mode: "events", days: 3, from: "sub" } }));
    expect(c.describe).toBe(false);
    expect(c.notify).toEqual({ labels: ["person"] }); // alerts still work: straight from the detector
    expect(c.record).toEqual({ stream: "garage", days: 3, eventsOnly: true });
    expect(c.detect?.maxFps).toBe(2);
  });
  it("refuses an indoor camera with describe or deliveries in the config file (rule 7)", () => {
    const one = (c: object) => () => parseConfig({ cameras: [{ id: "kitchen", name: "Kitchen", live: { tile: "k", full: "k" }, ...c }] });
    expect(one({ indoor: true, describe: true })).toThrow(/rule 7/);
    expect(one({ indoor: true, deliveries: true })).toThrow(/rule 7/);
    expect(one({ indoor: true })).not.toThrow();
    expect(one({ describe: true, deliveries: true })).not.toThrow();
    expect(claudeMaySee({ indoor: true, describe: true })).toBe(false);
    expect(claudeMaySee({ indoor: false, describe: true })).toBe(true);
  });
  it.each(["config/porchlight.json", "docker/porchlight.json", "config/dev.json", "config/dev.example.json"])("%s still parses", (f) => {
    const file = path.join(__dirname, "../../..", f);
    if (!existsSync(file)) return; // private files aren't in the public tree
    expect(() => parseConfig(JSON.parse(readFileSync(file, "utf8")))).not.toThrow();
  });
  it("glass and barks: listened for only when chosen, pushed only while listened for, even without detection", () => {
    expect(toCamera(garage()).sounds).toBeUndefined(); // off until set
    const c = toCamera(garage({ sounds: ["glass_break"], notify: ["person", "glass_break", "dog_bark"] }));
    expect(c.sounds).toEqual({ labels: ["glass_break"] });
    expect(c.notify?.labels).toEqual(["person", "glass_break"]); // no bark push: barks aren't listened for
    const deaf = toCamera(garage({ sounds: ["dog_bark"], notify: ["person", "dog_bark"], detect: { on: false, labels: [] } }));
    expect(deaf.notify?.labels).toEqual(["dog_bark"]); // a sound needs no detection
    expect(deaf.detect).toBeUndefined();
  });
  it("the config takes glass and bark settings and refuses others", () => {
    const one = (sounds: object) => () => parseConfig({ cameras: [{ id: "p", name: "P", live: { tile: "p", full: "p" }, sounds }] });
    expect(one({ labels: ["glass_break", "dog_bark"], thresholds: { dog_bark: 0.7 }, minDbfs: { glass_break: -35 } })).not.toThrow();
    expect(one({ labels: ["glass_break"], minDbfs: { glass_break: 3 } })).toThrow();
    expect(one({ labels: ["gunshot"] })).toThrow();
    expect(one({ labels: [] })).toThrow();
    expect(one({ labels: ["dog_bark"], thresholds: { dog_bark: 1.5 } })).toThrow();
    expect(one({ labels: ["dog_bark"], thresholds: { gunshot: 0.5 } })).toThrow();
  });
  it("leaves recording and detection out when off", () => {
    const c = toCamera(garage({ record: { mode: "off", days: 5, from: "main" }, detect: { on: false, labels: [] } }));
    expect(c.record).toBeUndefined();
    expect(c.detect).toBeUndefined();
  });
  it("merges onto the base config and refuses taken ids or stream names", () => {
    const base = { port: 1, go2rtcUrl: "http://g.invalid", webDir: "/x", cameras: [{ id: "back_yard", name: "Back yard", live: { tile: "a", full: "b" } }] };
    const m = merge(base, [garage()], yamlStreams(baseYaml));
    expect(m.cameras.map((c) => (c as { id: string }).id)).toEqual(["back_yard", "garage"]);
    expect(() => parseConfig(m)).not.toThrow();
    expect(() => merge(base, [garage({ id: "back_yard" })], [])).toThrow(/already/);
    expect(() => merge(base, [garage({ id: "yard_cam" })], yamlStreams(baseYaml))).toThrow(/already/);
    expect(() => merge(base, [garage(), garage()], [])).toThrow(/already/);
    // another added camera's sub stream name, in either order: one YAML key twice (DEPLOY-11)
    const other = garage({ id: "garage_sub", sub: null });
    expect(() => merge(base, [garage(), other], [])).toThrow(/already/);
    expect(() => merge(base, [other, garage()], [])).toThrow(/already/);
  });
  it("reads go2rtc's stream names", () => {
    expect(yamlStreams(baseYaml)).toEqual(["yard_cam", "yard_cam_mjpeg"]);
  });
  it("writes go2rtc streams with logins as credentials", () => {
    const y = go2rtcYaml([garage(), garage({ id: "shed", sub: null, user: "" })], { garage: { user: true, pass: true }, shed: { user: false, pass: false } });
    expect(y).toContain('  garage:\n    - "rtsp://${CAM_garage_user}:${CAM_garage_pass}@192.0.2.50:554/cam/realmonitor?channel=1&subtype=0"');
    expect(y).toContain('  garage_sub:\n    - "rtsp://${CAM_garage_user}:${CAM_garage_pass}@192.0.2.50:554/cam/realmonitor?channel=1&subtype=1"');
    expect(y).toContain('  shed:\n    - "rtsp://192.0.2.50:554');
    expect(y).not.toContain("shed_sub");
    expect(go2rtcYaml([], {})).toContain("streams: {}");
  });
  it("makes ids from names", () => {
    expect(slug("Garage door", new Set())).toBe("garage_door");
    expect(slug("Garage", new Set(["garage"]))).toBe("garage_2");
    expect(slug("Garage", new Set(["garage_sub"]))).toBe("garage_2");
    expect(slug("2nd floor", new Set())).toBe("cam_2nd_floor");
    expect(slug("Élan Café!", new Set())).toBe("elan_cafe");
  });
});

async function serve(o: {
  probe?: (url: string) => Promise<ProbeResult>;
  admin?: boolean;
  streams?: Record<string, { producers?: { url?: string }[] }> | null; // null: go2rtc down
  resolve?: (host: string) => Promise<string[]>;
}) {
  const dir = mkdtempSync(path.join(tmpdir(), "porchlight-setup-"));
  const store = new AddedStore(dir);
  const probed: string[] = [];
  const app = express();
  app.use(express.json());
  app.use(
    "/api/setup/cameras",
    cameraSetupRoutes({
      store,
      cameras: () => parseConfig(realConfig).cameras.slice(0, 2), // back yard + front porch, from the config file
      baseIds: new Set(["back_yard"]),
      go2rtcStreams: async () => {
        if (o.streams === null) throw new Error("go2rtc down");
        return o.streams ?? { yard_cam: { producers: [{ url: "rtsp://admin:***@192.0.2.81:554/x" }] } };
      },
      resolve: o.resolve ?? (async () => []),
      probe: async (url) => {
        probed.push(url);
        return o.probe ? o.probe(url) : { ok: true, video: { codec: "h264", width: 1920, height: 1080, fps: 15 }, audio: null };
      },
      isAdmin: () => o.admin ?? true,
      now: () => 1000,
    }),
  );
  const server = await listenLocal(app);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/setup/cameras`;
  const call = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(base + p, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  return { dir, store, probed, call, close: () => server.close() };
}

const form = {
  name: "Garage",
  indoor: false,
  note: "the driveway",
  brand: "dahua",
  main: "rtsp://admin:pw@192.0.2.50:554/cam/realmonitor?channel=1&subtype=0",
  sub: "rtsp://192.0.2.50:554/cam/realmonitor?channel=1&subtype=1",
  user: "admin",
  password: "s3cret",
  record: { mode: "continuous", days: 5, from: "sub" },
  detect: { on: true, labels: ["person", "car"] },
  describe: true,
  notify: ["person"],
};

describe.each(CONFIG_FILES)("setup routes (%s)", (_name, file) => {
  beforeAll(() => {
    realConfig = load(file);
  });

  it("is admin-only", async () => {
    const s = await serve({ admin: false });
    expect((await s.call("GET", "/")).status).toBe(403);
    expect((await s.call("POST", "/", form)).status).toBe(403);
    s.close();
  });

  it("adds a camera: settings in cameras.json, the login only in the spool", async () => {
    const s = await serve({});
    const r = await s.call("POST", "/", form);
    expect(r.status).toBe(201);
    expect(r.body.camera).toMatchObject({ id: "garage", main: "rtsp://192.0.2.50:554/cam/realmonitor?channel=1&subtype=0", streams: { main: "garage", sub: "garage_sub" } });
    const file = readFileSync(path.join(s.dir, "cameras.json"), "utf8");
    expect(file).not.toContain("s3cret");
    expect(file).not.toContain("pw@");
    expect(JSON.parse(file).revision).toBe(1);
    const spool = path.join(s.dir, "camera-secrets", "garage.json");
    expect(JSON.parse(readFileSync(spool, "utf8"))).toEqual({ user: "admin", password: "s3cret" });
    expect(statSync(spool).mode & 0o777).toBe(0o600);
    const list = await s.call("GET", "/");
    expect(list.body.added.map((a: Added) => a.id)).toEqual(["garage"]);
    s.close();
  });

  it("edits keep the saved password unless a new one is typed, and removing drops the camera", async () => {
    const s = await serve({});
    await s.call("POST", "/", form);
    const spool = path.join(s.dir, "camera-secrets", "garage.json");
    // pretend apply.sh consumed the spool
    writeFileSync(spool, "");
    const { rmSync } = await import("node:fs");
    rmSync(spool);
    const r = await s.call("PUT", "/garage", { ...form, name: "Garage side", password: null });
    expect(r.status).toBe(200);
    expect(r.body.camera.name).toBe("Garage side");
    expect(existsSync(spool)).toBe(false); // same user, no password: nothing to send
    await s.call("PUT", "/garage", { ...form, user: "viewer", password: "" });
    expect(JSON.parse(readFileSync(spool, "utf8"))).toEqual({ user: "viewer", password: null });
    const d = await s.call("DELETE", "/garage");
    expect(d.body.revision).toBe(4);
    expect(s.store.read().cameras).toEqual([]);
    expect((await s.call("DELETE", "/garage")).status).toBe(404);
    s.close();
  });

  it("refuses bad addresses", async () => {
    const s = await serve({});
    expect((await s.call("POST", "/", { ...form, main: "exec:sh -c id" })).status).toBe(400);
    expect((await s.call("POST", "/", { ...form, sub: "rtsp://h/a#b" })).status).toBe(400);
    expect((await s.call("POST", "/", { ...form, record: { mode: "events", days: 5, from: "main" }, detect: { on: false, labels: [] } })).body.error).toMatch(/detection/);
    s.close();
  });

  it("tests a new camera with ffprobe, but never one go2rtc already reads", async () => {
    const s = await serve({});
    const ok = await s.call("POST", "/test", { main: form.main, sub: form.sub, user: "admin", password: "p w" });
    expect(ok.body.main.ok).toBe(true);
    expect(s.probed).toEqual([
      "rtsp://admin:p%20w@192.0.2.50:554/cam/realmonitor?channel=1&subtype=0",
      "rtsp://admin:p%20w@192.0.2.50:554/cam/realmonitor?channel=1&subtype=1",
    ]);
    const busy = await s.call("POST", "/test", { main: "rtsp://192.0.2.81:554/cam/realmonitor?channel=1&subtype=2", user: "admin", password: "x" });
    expect(busy.status).toBe(409);
    expect(s.probed).toHaveLength(2);
    s.close();
  });

  it("never saves a camera at a host go2rtc already reads, however it's written (rule 1, DEPLOY-4)", async () => {
    const s = await serve({ resolve: async (h) => (h === "porch.lan" ? ["192.0.2.81"] : []) });
    for (const main of ["rtsp://192.0.2.81:554/other", "rtsp://0xc0000251/x", "rtsp://3221226065:8554/x", "rtsp://[::ffff:192.0.2.81]/x", "rtsp://PORCH.lan/x"]) {
      const r = await s.call("POST", "/", { ...form, main, sub: null });
      expect(r.status, main).toBe(409);
      expect(r.body.error).toMatch(/already connects to .*can't be added twice/);
    }
    expect((await s.call("POST", "/", { ...form, sub: "rtsp://192.0.2.81/x" })).status).toBe(409); // the sub alone is enough
    expect(s.store.read().cameras).toEqual([]);
    // Test refuses those spellings too, and its message no longer says to save
    const t = await s.call("POST", "/test", { main: "rtsp://0xc0000251/x" });
    expect(t.status).toBe(409);
    expect(t.body.error).not.toMatch(/save/);
    expect(s.probed).toEqual([]);
    s.close();
  });

  it("never saves two cameras at one host; a camera's own main and sub may share one", async () => {
    const s = await serve({});
    expect((await s.call("POST", "/", form)).status).toBe(201); // main and sub both at 192.0.2.50
    const twice = await s.call("POST", "/", { ...form, name: "Garage again" });
    expect(twice.status).toBe(409);
    expect(twice.body.error).toMatch(/Garage/);
    s.close();
  });

  it("edits: an added camera keeps its own host, can't move onto another's, and waits for go2rtc only to move", async () => {
    const streams = {
      yard_cam: { producers: [{ url: "rtsp://admin:***@192.0.2.81:554/x" }] },
      garage: { producers: [{ url: "rtsp://***@192.0.2.50:554/cam/realmonitor?channel=1&subtype=0" }] },
      garage_sub: { producers: [{ url: "rtsp://***@192.0.2.50:554/cam/realmonitor?channel=1&subtype=1" }] },
    };
    const s = await serve({ streams });
    s.store.write([garage()]);
    expect((await s.call("PUT", "/garage", { ...form, name: "Garage side" })).status).toBe(200);
    expect((await s.call("PUT", "/garage", { ...form, main: "rtsp://192.0.2.81/x", sub: null })).status).toBe(409);
    s.close();
    const down = await serve({ streams: null });
    down.store.write([garage()]);
    expect((await down.call("PUT", "/garage", { ...form, name: "Garage side" })).status).toBe(200);
    expect((await down.call("PUT", "/garage", { ...form, main: "rtsp://192.0.2.51/x", sub: null })).status).toBe(502);
    expect((await down.call("POST", "/", { ...form, name: "Shed", main: "rtsp://192.0.2.52/x", sub: null })).status).toBe(502);
    down.close();
  });

  it("still refuses a camera go2rtc reads when go2rtc 1.9.15+ masks the whole login", async () => {
    // 1.9.15 replaces user:pass@ with ***@ in every API answer (creds.SecretString)
    const s = await serve({ streams: { yard_cam: { producers: [{ url: "rtsp://***@192.0.2.81:554/x" }] } } });
    const busy = await s.call("POST", "/test", { main: "rtsp://192.0.2.81:554/cam/realmonitor?channel=1&subtype=2", user: "admin", password: "x" });
    expect(busy.status).toBe(409);
    expect(s.probed).toHaveLength(0);
    s.close();
  });
});

describe("apply-cli (root side)", { timeout: 60_000 }, () => { // starts the CLI several times: slow under emulation
  const cli = path.join(__dirname, "../src/apply-cli.ts");
  const tsx = path.join(__dirname, "../../../node_modules/.bin/tsx");

  function setup(extra: Record<string, string> = {}) {
    const d = mkdtempSync(path.join(tmpdir(), "porchlight-apply-"));
    mkdirSync(path.join(d, "state", "camera-secrets"), { recursive: true });
    writeFileSync(path.join(d, "base.json"), JSON.stringify({ port: 1, go2rtcUrl: "http://g.invalid", webDir: "/x", cameras: [{ id: "back_yard", name: "Back yard", live: { tile: "a", full: "b" } }] }));
    writeFileSync(path.join(d, "go2rtc.yaml"), baseYaml);
    const env = {
      ...process.env,
      PORCHLIGHT_APPLY_BASE: path.join(d, "base.json"),
      PORCHLIGHT_APPLY_BASE_GO2RTC: path.join(d, "go2rtc.yaml"),
      PORCHLIGHT_APPLY_STATE: path.join(d, "state"),
      PORCHLIGHT_APPLY_CONFIG: path.join(d, "porchlight.json"),
      PORCHLIGHT_APPLY_GO2RTC: path.join(d, "go2rtc-cameras.yaml"),
      PORCHLIGHT_APPLY_CREDS: path.join(d, "creds"),
      ...extra,
    };
    const run = (...args: string[]) => execFileSync(tsx, [cli, ...args], { env, encoding: "utf8", stdio: "pipe" });
    /** The CLI's stderr when it fails (what apply.sh would put in the status file). */
    const fails = (...args: string[]) => {
      try {
        run(...args);
      } catch (e) {
        return String((e as { stderr?: string }).stderr);
      }
      throw new Error("expected the CLI to fail");
    };
    return { d, run, fails };
  }

  it("writes config, go2rtc streams and logins; only what changed; removes what's gone", () => {
    const { d, run } = setup();
    const store = new AddedStore(path.join(d, "state"));
    store.write([garage()], { garage: { user: "ad min", password: "p#ss" } });
    expect(JSON.parse(run("files"))).toEqual({ revision: 1, changed: ["login:garage", "go2rtc", "config"] });
    expect(readFileSync(path.join(d, "creds", "garage_user"), "utf8")).toBe("ad%20min");
    expect(readFileSync(path.join(d, "creds", "garage_pass"), "utf8")).toBe("p%23ss");
    expect(statSync(path.join(d, "creds", "garage_pass")).mode & 0o777).toBe(0o600);
    expect(existsSync(path.join(d, "state", "camera-secrets", "garage.json"))).toBe(false);
    expect(readFileSync(path.join(d, "go2rtc-cameras.yaml"), "utf8")).toContain("${CAM_garage_user}:${CAM_garage_pass}@192.0.2.50");
    const cfg = JSON.parse(readFileSync(path.join(d, "porchlight.json"), "utf8"));
    expect(cfg.cameras.map((c: { id: string }) => c.id)).toEqual(["back_yard", "garage"]);

    // Nothing new: nothing rewritten. A user-name change keeps the password (null).
    expect(JSON.parse(run("files")).changed).toEqual([]);
    store.write([garage({ name: "Garage 2" })], { garage: { user: "viewer", password: null } });
    expect(JSON.parse(run("files")).changed).toEqual(["login:garage", "config"]);
    expect(readFileSync(path.join(d, "creds", "garage_pass"), "utf8")).toBe("p%23ss");

    store.write([]);
    expect(JSON.parse(run("files")).changed.sort()).toEqual(["config", "go2rtc", "login:garage"]);
    expect(existsSync(path.join(d, "creds", "garage_user"))).toBe(false);

    run("status", "3", "ok", "", "go2rtc", "app");
    expect(JSON.parse(readFileSync(path.join(d, "state", "apply-status.json"), "utf8"))).toMatchObject({ revision: 3, ok: true, restarted: ["go2rtc", "app"] });
  });

  it("container installs: logins named CAM_<id>_* (go2rtc reads the folder itself); works with no base files", () => {
    const { d, run } = setup({ PORCHLIGHT_APPLY_CRED_PREFIX: "CAM_" });
    const { rmSync } = require("node:fs") as typeof import("node:fs");
    rmSync(path.join(d, "base.json"));
    rmSync(path.join(d, "go2rtc.yaml"));
    new AddedStore(path.join(d, "state")).write([garage()], { garage: { user: "admin", password: "pw" } });
    run("files");
    expect(readFileSync(path.join(d, "creds", "CAM_garage_pass"), "utf8")).toBe("pw");
    expect(readFileSync(path.join(d, "go2rtc-cameras.yaml"), "utf8")).toContain("${CAM_garage_user}:${CAM_garage_pass}@");
    expect(parseConfig(JSON.parse(readFileSync(path.join(d, "porchlight.json"), "utf8"))).cameras.map((c) => c.id)).toEqual(["garage"]);
  });

  it("applies edits to config-file cameras, and going back to the file restores it byte for byte", () => {
    const { d, run } = setup();
    const store = new AddedStore(path.join(d, "state"));
    const baseText = readFileSync(path.join(d, "base.json"), "utf8");
    const raw = JSON.parse(baseText).cameras[0];
    store.write([], {}, { back_yard: { ...editOf(camOf(raw)), name: "Yard", updated: 1 } });
    expect(JSON.parse(run("files")).changed).toContain("config");
    expect(JSON.parse(readFileSync(path.join(d, "porchlight.json"), "utf8")).cameras[0]).toMatchObject({ id: "back_yard", name: "Yard", live: { tile: "a", full: "b" } });
    store.write([], {}, {});
    expect(JSON.parse(run("files")).changed).toEqual(["config"]);
    expect(readFileSync(path.join(d, "porchlight.json"), "utf8")).toBe(baseText);
  });

  it("refuses an added camera at a host the base go2rtc streams read, or two at one host (rule 1, DEPLOY-4)", () => {
    const { d, fails } = setup();
    const store = new AddedStore(path.join(d, "state"));
    store.write([garage({ main: "rtsp://0xc0000251:554/x", sub: null })]);
    expect(fails("files")).toMatch(/go2rtc already reads 192\.0\.2\.81 \(stream yard_cam\)/);
    store.write([garage(), garage({ id: "shed", sub: null })]);
    expect(fails("files")).toMatch(/camera garage already uses 192\.0\.2\.50/);
    expect(existsSync(path.join(d, "porchlight.json"))).toBe(false);
  });

  it("never writes through a link the app planted at a .tmp name (DEPLOY-1)", () => {
    const { d, run } = setup();
    const state = path.join(d, "state");
    const target = path.join(d, "homekit-state.yaml");
    writeFileSync(target, "pairings: keep\n", { mode: 0o600 });
    symlinkSync(target, path.join(state, "apply-status.json.tmp"));
    run("status", "1", "ok", "");
    expect(readFileSync(target, "utf8")).toBe("pairings: keep\n");
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path.join(state, "apply-status.json"), "utf8")).ok).toBe(true);
  });

  it("refuses a spooled login that links elsewhere, and never quotes a file in its error (DEPLOY-2)", () => {
    const { d, fails } = setup();
    const state = path.join(d, "state");
    const secret = path.join(d, "PORCH_PASS");
    writeFileSync(secret, "hunter2pass\n");
    new AddedStore(state).write([garage()]);
    symlinkSync(secret, path.join(state, "camera-secrets", "garage.json"));
    const linked = fails("files");
    expect(linked).toMatch(/camera-secrets\/garage\.json can't be read/);
    expect(linked).not.toContain("hunter2");
    expect(readFileSync(secret, "utf8")).toBe("hunter2pass\n"); // and not deleted
    // a plain file that isn't JSON: named, not quoted (V8's error quotes short inputs whole)
    rmSync(path.join(state, "camera-secrets", "garage.json"));
    writeFileSync(path.join(state, "camera-secrets", "garage.json"), "hunter2pass");
    const bad = fails("files");
    expect(bad).toMatch(/garage\.json isn't valid JSON/);
    expect(bad).not.toContain("hunter2");
  });

  it("refuses a camera-secrets folder that's a link, and empties nothing through it (DEPLOY-2)", () => {
    const { d, fails } = setup();
    const state = path.join(d, "state");
    const victim = path.join(d, "etc");
    mkdirSync(victim);
    writeFileSync(path.join(victim, "garage.json"), "{}");
    writeFileSync(path.join(victim, "porchlight.json"), "{}");
    new AddedStore(state).write([garage()]);
    rmSync(path.join(state, "camera-secrets"), { recursive: true });
    symlinkSync(victim, path.join(state, "camera-secrets"));
    expect(fails("files")).toMatch(/camera-secrets isn't a folder/);
    expect(existsSync(path.join(victim, "garage.json"))).toBe(true);
    expect(existsSync(path.join(victim, "porchlight.json"))).toBe(true);
  });

  it("refuses a cameras.json that's a link, dangling too (never read as no cameras)", () => {
    const { d, fails } = setup();
    symlinkSync(path.join(d, "nowhere.json"), path.join(d, "state", "cameras.json"));
    expect(fails("files")).toMatch(/cameras\.json can't be read/);
    expect(existsSync(path.join(d, "porchlight.json"))).toBe(false);
  });

  it("refuses a hand-edited cameras.json with a dangerous address and writes nothing", () => {
    const { d, run } = setup();
    writeFileSync(path.join(d, "state", "cameras.json"), JSON.stringify({ revision: 1, cameras: [{ ...garage(), main: "exec:sh" }] }));
    expect(() => run("files")).toThrow();
    expect(existsSync(path.join(d, "porchlight.json"))).toBe(false);
    expect(existsSync(path.join(d, "go2rtc-cameras.yaml"))).toBe(false);
  });
});

describe.each(CONFIG_FILES)("config-file cameras edited in the app (%s)", (_name, file) => {
  beforeAll(() => {
    realConfig = load(file);
  });

  it("saving the page unchanged leaves every camera exactly as the config file has it", () => {
    for (const raw of realConfig.cameras) {
      const edit = { ...editOf(camOf(raw)), updated: 1 };
      expect(camOf(applyEdit(structuredClone(raw), edit))).toEqual(camOf(raw));
    }
  });

  it("changes only what the page shows and keeps the rest (thresholds, zones rule, streams, package alerts)", () => {
    const raw = unheard("front_porch");
    const e = { ...editOf(camOf(raw)), updated: 1 };
    const out = camOf(applyEdit(raw, { ...e, name: "Porch", record: { mode: "continuous", days: 14 }, notify: ["person"] }));
    const was = camOf(unheard("front_porch")); // the streams stay the file's own (names are the house's, not repeated here)
    expect(out).toMatchObject({ name: "Porch", live: was.live, onlyInZones: ["car"], record: { stream: was.record!.stream, days: 14 } });
    expect(out.detect?.thresholds).toEqual({ person: 0.65 });
    expect(out.notify?.labels).toEqual(["person", "package"]); // package alerts follow the package check, not the page
    // package check off: no package alerts
    expect(camOf(applyEdit(unheard("front_porch"), { ...e, deliveries: false })).notify?.labels).toEqual(["person", "car"]);
  });

  it("keeps package pictures (packageFrames) while the package check is on, drops them with it", () => {
    const raw = { ...rawCam("front_porch"), packageFrames: { everyMinutes: 30, hours: 24, until: "2027-03-07" } };
    const e = { ...editOf(camOf(raw)), updated: 1 };
    expect(camOf(applyEdit(structuredClone(raw), e)).packageFrames).toEqual(raw.packageFrames);
    const off = applyEdit(structuredClone(raw), { ...e, deliveries: false });
    expect(off.packageFrames).toBeUndefined();
    expect(() => camOf(off)).not.toThrow(); // still a valid camera
  });

  it("glass and barks: the page turns them on and off, the file's thresholds stay", () => {
    const raw = { ...unheard("front_porch"), sounds: { labels: ["dog_bark"], thresholds: { dog_bark: 0.8 } } };
    const e = { ...editOf(camOf(raw)), updated: 1 };
    expect(e.sounds).toEqual(["dog_bark"]);
    expect(camOf(applyEdit(structuredClone(raw), e))).toEqual(camOf(raw)); // an unchanged save changes nothing
    const both = camOf(applyEdit(structuredClone(raw), { ...e, sounds: ["glass_break", "dog_bark"], notify: [...e.notify, "glass_break"] }));
    expect(both.sounds).toEqual({ labels: ["glass_break", "dog_bark"], thresholds: { dog_bark: 0.8 } });
    expect(both.notify?.labels).toContain("glass_break");
    const off = applyEdit(structuredClone(raw), { ...e, sounds: [], notify: [...e.notify, "glass_break"] });
    expect(off.sounds).toBeUndefined();
    expect(camOf(off).notify?.labels).not.toContain("glass_break"); // nothing to push while it isn't listened for
    const noDetect = camOf(applyEdit(structuredClone(raw), { ...e, detect: { on: false, labels: [] }, notify: ["person", "dog_bark"] }));
    expect(noDetect.notify?.labels).toEqual(["dog_bark"]);
  });

  it("follows the same rules as an added camera", () => {
    const e = { ...editOf(camOf(rawCam("back_yard"))), updated: 1 };
    const indoor = camOf(applyEdit(rawCam("back_yard"), { ...e, indoor: true, describe: true }));
    expect(indoor.describe).toBe(false); // indoor frames never leave the house
    expect(indoor.note).toBeUndefined();
    const noRecord = camOf(applyEdit(rawCam("front_porch"), { ...editOf(camOf(rawCam("front_porch"))), record: { mode: "off", days: 5 }, updated: 1 }));
    expect(noRecord.record).toBeUndefined();
    expect(noRecord.faces).toBe(false); // faces come from the recording
    expect(noRecord.deliveries).toBe(false);
    const noDetect = camOf(applyEdit(unheard("front_porch"), { ...editOf(camOf(unheard("front_porch"))), detect: { on: false, labels: [] }, updated: 1 }));
    expect(noDetect.detect).toBeUndefined();
    expect(noDetect.notify).toBeUndefined();
    const events = camOf(applyEdit(rawCam("back_yard"), { ...e, record: { mode: "events", days: 3 } }));
    expect(events.record).toMatchObject({ stream: camOf(rawCam("back_yard")).record!.stream, days: 3, eventsOnly: true });
    expect(camOf(applyEdit(rawCam("kitchen"), { ...editOf(camOf(rawCam("kitchen"))), record: { mode: "continuous", days: 5 }, updated: 1 })).record?.eventsOnly).toBeFalsy();
  });

  it("routes: list with the current choices, save, reset; never an added or unknown camera", async () => {
    const s = await serve({});
    const list = await s.call("GET", "/");
    expect(list.body.base.map((b: { id: string }) => b.id)).toEqual(["back_yard", "front_porch"]);
    const porch = list.body.base[1];
    expect(porch).toMatchObject({ edited: false, edit: { name: "Front porch", faces: true, sound: true, deliveries: true, record: { mode: "continuous", days: 5 } }, streams: { live: camOf(rawCam("front_porch")).live!.full } });

    const { updated: _u, ...form } = porch.edit;
    expect((await s.call("PUT", "/base/front_porch", { ...form, name: "Porch" })).status).toBe(200);
    expect(s.store.read().edits.front_porch).toMatchObject({ name: "Porch", updated: 1000 });
    const after = await s.call("GET", "/");
    expect(after.body.base[1]).toMatchObject({ edited: true, edit: { name: "Porch" } });
    expect(after.body.cameras.find((c: { id: string }) => c.id === "front_porch")).toMatchObject({ name: "Porch", edited: true });

    expect((await s.call("PUT", "/base/front_porch", { ...form, record: { mode: "events", days: 5 }, detect: { on: false, labels: [] } })).status).toBe(400);
    expect((await s.call("PUT", "/base/nope", form)).status).toBe(404);
    expect((await s.call("POST", "/", { name: "Garage", indoor: false, brand: "other", main: "rtsp://192.0.2.60/x", record: { mode: "continuous", days: 5, from: "main" }, detect: { on: true, labels: ["person"] }, notify: [] })).status).toBe(201);
    const addedId = s.store.read().cameras[0].id;
    expect((await s.call("PUT", `/base/${addedId}`, form)).status).toBe(404); // added cameras use their own page
    expect(s.store.read().edits.front_porch.name).toBe("Porch"); // adding a camera kept the edit

    expect((await s.call("DELETE", "/base/front_porch")).status).toBe(200);
    expect(s.store.read().edits).toEqual({});
    expect((await s.call("DELETE", "/base/front_porch")).status).toBe(404);
    s.close();
  });
});
