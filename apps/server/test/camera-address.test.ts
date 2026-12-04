import { describe, expect, it } from "vitest";
import express from "express";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { AddedStore, blockedAddress, cameraSetupRoutes, checkHosts, couldBe3xx, pinHost, probePinned, redirectWatch, yamlHosts, type LocalNet, type ProbeResult } from "../src/camerasetup.js";
import { listenLocal } from "./listen.js";

// Public review 2.4: a camera address an admin types is dialled by ffprobe (Test) and go2rtc. It must never reach
// Porchlight's own services, this machine, link-local / metadata addresses, or follow a second DNS answer or an RTSP
// redirect somewhere nobody checked; and Tests can't pile up ffprobes.

const LOCAL: LocalNet = { addrs: ["192.0.2.200"], nets: ["172.18.0.0/16"] }; // this machine, and its container network

async function serve(o: { resolve?: (h: string) => Promise<string[]>; probe?: (url: string, address: string) => Promise<ProbeResult> } = {}) {
  const store = new AddedStore(mkdtempSync(path.join(tmpdir(), "porchlight-camaddr-")));
  const probed: { url: string; address: string }[] = [];
  const app = express();
  app.use(express.json());
  app.use(
    "/api/setup/cameras",
    cameraSetupRoutes({
      store,
      cameras: () => [],
      baseIds: new Set(),
      go2rtcStreams: async () => ({}),
      resolve: o.resolve ?? (async () => []),
      local: () => LOCAL,
      probe: async (url, address) => {
        probed.push({ url, address });
        return o.probe ? o.probe(url, address) : { ok: true, video: { codec: "h264", width: 1920, height: 1080, fps: 15 }, audio: null };
      },
      isAdmin: () => true,
      now: () => 1000,
    }),
  );
  const server = await listenLocal(app);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/setup/cameras`;
  const call = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(base + p, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  return { store, probed, call, close: () => server.close() };
}

const form = { name: "Garage", indoor: false, main: "rtsp://192.0.2.50:554/live", sub: null, user: "admin", password: "pw", record: { mode: "continuous", days: 5, from: "main" }, detect: { on: true, labels: ["person"] }, notify: [] };

describe("where a camera may be (2.4)", () => {
  const refused = [
    "rtsp://127.0.0.1:1984/api/config",
    "rtsp://127.9.9.9/x",
    "rtsp://[::1]:8554/x",
    "rtsp://localhost/x",
    "rtsp://cam.localhost/x",
    "rtsp://go2rtc:8554/porch",
    "rtsp://search:8092/search",
    "rtsp://APP:8090/x",
    "rtsp://169.254.169.254/latest/meta-data",
    "rtsp://[fe80::1]/x",
    "rtsp://0.0.0.0/x",
    "rtsp://2130706433/x", // 127.0.0.1 as one number
    "rtsp://[::ffff:127.0.0.1]/x",
    "rtsp://192.0.2.200/x", // this machine
    "rtsp://172.18.0.5:8092/x", // another container on Porchlight's own network
  ];

  it("refuses to test or save a camera at Porchlight's own services, this machine or a special address", async () => {
    const s = await serve();
    for (const main of refused) {
      const t = await s.call("POST", "/test", { main });
      expect(t.status, main).toBe(400);
      expect(t.body.error, main).toMatch(/not a camera/);
      const saved = await s.call("POST", "/", { ...form, main });
      expect(saved.status, main).toBe(400);
      expect((await s.call("POST", "/", { ...form, sub: main })).status, `sub ${main}`).toBe(400);
    }
    expect(s.probed).toEqual([]);
    expect(s.store.read().cameras).toEqual([]);
    // a real camera still tests and saves
    expect((await s.call("POST", "/test", { main: form.main })).body.main.ok).toBe(true);
    expect((await s.call("POST", "/", form)).status).toBe(201);
    s.close();
  });

  it("checks a moved address on edit (PUT), and lets an unchanged one save", async () => {
    const s = await serve();
    const made = await s.call("POST", "/", form);
    expect(made.status).toBe(201);
    const id = made.body.camera.id;
    for (const main of ["rtsp://127.0.0.1:8554/porch", "rtsp://go2rtc:8554/x", "rtsp://169.254.169.254/x"]) {
      const r = await s.call("PUT", `/${id}`, { ...form, main });
      expect(r.status, main).toBe(400);
      expect(r.body.error, main).toMatch(/not a camera/);
    }
    expect(s.store.read().cameras[0].main).toBe(form.main);
    expect((await s.call("PUT", `/${id}`, { ...form, name: "Garage door" })).status).toBe(200);
    s.close();
  });

  it("saves a name only if it resolves now, to an address a camera may have (go2rtc resolves it again later)", async () => {
    const s = await serve({ resolve: async (h) => (h === "cam.example" ? ["192.0.2.60"] : []) });
    const gone = await s.call("POST", "/", { ...form, main: "rtsp://nowhere.example/live" });
    expect(gone.status).toBe(400);
    expect(gone.body.error).toMatch(/doesn't resolve.*IP address/);
    expect((await s.call("POST", "/", { ...form, sub: "rtsp://nowhere.example/sub" })).status).toBe(400);
    expect(s.store.read().cameras).toEqual([]);
    expect((await s.call("POST", "/", { ...form, main: "rtsp://cam.example/live" })).status).toBe(201);
    s.close();
  });

  it("refuses a name that resolves to one of those", async () => {
    const s = await serve({ resolve: async (h) => (h === "evil.example" ? ["198.51.100.4", "127.0.0.1"] : h === "meta.example" ? ["169.254.169.254"] : []) });
    for (const main of ["rtsp://evil.example/x", "rtsp://meta.example/x"]) {
      expect((await s.call("POST", "/test", { main })).status, main).toBe(400);
      expect((await s.call("POST", "/", { ...form, main })).status, main).toBe(400);
    }
    expect(s.probed).toEqual([]);
    s.close();
  });

  it("refuses on the root side too, by name and address (apply.ts runs checkHosts)", () => {
    const cam = (main: string) => ({ id: "garage", main, sub: null }) as never;
    for (const main of ["rtsp://go2rtc:8554/x", "rtsp://127.0.0.1/x", "rtsp://169.254.169.254/x", "rtsp://[::1]/x"]) expect(() => checkHosts([cam(main)], new Map()), main).toThrow(/not a camera/);
    expect(() => checkHosts([cam("rtsp://192.0.2.50/x")], new Map())).not.toThrow();
  });

  // The deploy must never refuse the reference install's own cameras: only cameras added in the app are checked, and its
  // base go2rtc.yaml (exec / ffmpeg sources reading go2rtc's own restream on 127.0.0.1) only says which hosts are taken.
  const BASE = path.join(__dirname, "../../../deploy/go2rtc/go2rtc.yaml");
  it.skipIf(!existsSync(BASE))("leaves the reference install's base streams alone (apply.sh with no added cameras)", () => {
    const hosts = yamlHosts(readFileSync(BASE, "utf8"));
    expect(hosts.size).toBeGreaterThan(0);
    expect([...hosts.keys()].filter((h) => h.startsWith("127."))).toEqual([]); // exec lines aren't rtsp sources
    expect(() => checkHosts([], hosts)).not.toThrow();
  });

  it("dials the address the name resolved to once, never a second answer (DNS rebinding)", async () => {
    let n = 0;
    const s = await serve({ resolve: async (h) => (h === "cam.example" ? (n++ === 0 ? ["192.0.2.60"] : ["127.0.0.1"]) : []) });
    const t = await s.call("POST", "/test", { main: "rtsp://cam.example:554/live", user: "admin", password: "pw" });
    expect(t.status).toBe(200);
    expect(s.probed).toEqual([{ url: "rtsp://admin:pw@cam.example:554/live", address: "192.0.2.60" }]);
    s.close();
    expect(await pinHost("cam.example", LOCAL, async () => ["192.0.2.61", "192.0.2.62"])).toEqual({ address: "192.0.2.61" });
    expect(await pinHost("nowhere.example", LOCAL, async () => [])).toEqual({ error: "nowhere.example doesn't resolve to an address" });
    expect(blockedAddress("10.0.0.5", LOCAL)).toBeNull();
  });

  it("refuses carrier-grade NAT, where Alibaba Cloud's metadata service lives", async () => {
    // built from the range's own notation: the export refuses any single address written in it
    const [net] = "100.64.0.0/10".split("/");
    expect(blockedAddress(net, LOCAL)).toMatch(/special address/);
    expect(await pinHost("meta.example", LOCAL, async () => [net])).toEqual({ error: expect.stringMatching(/resolves to .*special address/) });
    expect(blockedAddress("172.31.0.5", LOCAL)).toBeNull(); // the next range over is fine
  });

  it("runs one Test at a time", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const s = await serve({
      probe: async () => {
        await held;
        return { ok: true, video: { codec: "h264", width: 1, height: 1, fps: null }, audio: null };
      },
    });
    const first = s.call("POST", "/test", { main: "rtsp://192.0.2.50/x" });
    await new Promise((r) => setTimeout(r, 50));
    const second = await s.call("POST", "/test", { main: "rtsp://192.0.2.51/x" });
    expect(second.status).toBe(429);
    release();
    expect((await first).status).toBe(200);
    expect((await s.call("POST", "/test", { main: "rtsp://192.0.2.51/x" })).status).toBe(200); // free again
    s.close();
  });
});

describe("the Test's relay (2.4)", () => {
  /** A fake camera on 127.0.0.1 that answers every request with `answer`; counts connections. */
  async function camera(answer: string) {
    const seen: string[] = [];
    const server = createServer((c) => c.on("data", (d) => (seen.push(d.toString()), c.write(answer))));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { port: (server.address() as AddressInfo).port, seen, close: () => server.close() };
  }
  /** What ffprobe does first: OPTIONS on the URL it was given, then read the answer. */
  const client = (url: string) =>
    new Promise<string>((resolve) => {
      const u = new URL(url);
      const s: Socket = connect(Number(u.port), u.hostname, () => s.write(`OPTIONS ${url} RTSP/1.0\r\nCSeq: 1\r\n\r\n`));
      let got = "";
      s.on("data", (d) => (got += d.toString()));
      s.on("close", () => resolve(got));
      s.on("error", () => resolve(got));
      setTimeout(() => s.destroy(), 500);
    });

  it("hands ffprobe a 127.0.0.1 address that reaches only the pinned camera, login kept", async () => {
    const cam = await camera("RTSP/1.0 200 OK\r\nCSeq: 1\r\nPublic: DESCRIBE\r\n\r\n");
    let asked = "";
    const r = await probePinned(`rtsp://admin:p%20w@cam.example:${cam.port}/live?ch=1`, "127.0.0.1", async (url) => {
      asked = url;
      const answer = await client(url);
      return answer.includes("200 OK") ? { ok: true, video: { codec: "h264", width: 1, height: 1, fps: null }, audio: null } : { ok: false, error: answer };
    });
    expect(r.ok).toBe(true);
    expect(asked).toMatch(/^rtsp:\/\/admin:p%20w@127\.0\.0\.1:\d+\/live\?ch=1$/);
    expect(asked).not.toContain(`:${cam.port}/`);
    expect(cam.seen[0]).toMatch(/^OPTIONS /);
    cam.close();
  });

  it("ends the test on a redirect after a padded answer too (the whole handshake is read, not its first 64 KB)", async () => {
    const pad = "x".repeat(70_000);
    const cam = await camera(`RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Length: ${pad.length}\r\n\r\n${pad}RTSP/1.0 302 Moved\r\nCSeq: 2\r\nLocation: rtsp://127.0.0.1:1984/api/config\r\n\r\n`);
    let answer = "";
    const r = await probePinned(`rtsp://cam.example:${cam.port}/live`, "127.0.0.1", async (url) => {
      answer = await client(url);
      return { ok: true, video: { codec: "h264", width: 1, height: 1, fps: null }, audio: null };
    });
    expect(answer).not.toContain("Location");
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/redirect/) });
    cam.close();
  });

  // Fable's secondary review: each of these made real ffprobe 9.0.1 dial the unchecked Location through the old pattern
  const SNEAKY = ["RTSP/1.0 302x Found", "RTSP/1.0 +302 Found", "RTSP/1.0 0302 Found", "RTSP/1 302 Found", "RTSP/1.0\t302 Found", "RTSP/1.0 3\r02 Found"];

  it("reads a status the way ffmpeg's atoi does, so no spelling of a 3xx gets past (Fable M2)", () => {
    for (const w of ["302", "302x", "+302", "0302", "000000000000000000000000000000000000000000000000000000000000302", "4294967598", "-4294966994", "\v302", "3020"])
      expect(couldBe3xx(w), w).toBe(true); // 3020: a long line or word cut short leaves "302"
    for (const w of ["200", "401", "404", "454", "551", "", "x302", "29", "-302", "OK"]) expect(couldBe3xx(w), w).toBe(false);
    const seen = (...chunks: string[]) => {
      const w = redirectWatch();
      return chunks.some((c) => w(c));
    };
    for (const line of SNEAKY) expect(seen(`${line}\r\nCSeq: 1\r\nLocation: rtsp://127.0.0.1:1984/\r\n\r\n`), line).toBe(true);
    // split anywhere, padded with spaces, after a body or an interleaved packet that ffmpeg skips
    const spaced = `RTSP/1.0${" ".repeat(40)}`;
    expect(seen(spaced, "302 Found\r\n")).toBe(true);
    expect(seen("RTS", "P/1.0 30", "2 Found\r\n")).toBe(true);
    expect(seen("$\x00\x00\x02ABRTSP/1.0 302 Found\r\n")).toBe(true);
    expect(seen(`RTSP/1.0${" ".repeat(5000)}`)).toBe(true); // padding past ffmpeg's line: never a real camera
    // a real camera's answers pass
    expect(seen("RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Base: rtsp://192.0.2.5/rtsp/live/\r\n\r\n", "v=0\r\na=control:rtsp://192.0.2.5/rtsp/live/track1\r\n", "RTSP/1.0 401 Unauthorized\r\n\r\n")).toBe(false);
    expect(seen("RTSP/1.0 200 OK\r\nCSeq: 1\r\n", "\r\n")).toBe(false);
  });

  it("ends the test on each of those through the relay, a status split across packets included (Fable M2)", async () => {
    for (const parts of [...SNEAKY.map((l) => [`${l}\r\nCSeq: 1\r\nLocation: rtsp://127.0.0.1:1984/\r\n\r\n`]), [`RTSP/1.0${" ".repeat(40)}`, "302 Found\r\nCSeq: 1\r\nLocation: rtsp://127.0.0.1:1984/\r\n\r\n"]]) {
      const server = createServer((c) =>
        c.once("data", () => {
          c.write(parts[0]);
          if (parts[1]) setTimeout(() => c.write(parts[1]), 50);
        }),
      );
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      let answer = "";
      const r = await probePinned(`rtsp://cam.example:${(server.address() as AddressInfo).port}/live`, "127.0.0.1", async (url) => {
        answer = await client(url);
        return { ok: false, error: "whatever ffprobe said" };
      });
      expect(answer, parts[0]).not.toContain("Location"); // the redirect never reached ffprobe
      expect(r, parts[0]).toEqual({ ok: false, error: expect.stringMatching(/redirect/) });
      server.close();
    }
  });

  it("ends the test on an RTSP redirect instead of following it", async () => {
    const cam = await camera("RTSP/1.0 302 Moved\r\nCSeq: 1\r\nLocation: rtsp://127.0.0.1:1984/api/config\r\n\r\n");
    let answer = "";
    const r = await probePinned(`rtsp://cam.example:${cam.port}/live`, "127.0.0.1", async (url) => {
      answer = await client(url);
      return { ok: false, error: "whatever ffprobe said" };
    });
    expect(answer).not.toContain("Location"); // the redirect never reached ffprobe
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/redirect/) });
    cam.close();
  });
});
