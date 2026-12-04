import { describe, expect, it } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuthStore, readCookie } from "../src/auth.js";
import { createUpgradeHandler } from "../src/upgrade.js";
import { proxyUpgrade } from "../src/wsproxy.js";
import { originCheck } from "../src/origin.js";

const originOk = originCheck(["https://porchlight.example.com"]);

/** Send raw bytes to 127.0.0.1:port and collect everything until the server closes (or `ms` passes). */
function raw(port: number, bytes: string, ms = 500): Promise<string> {
  return new Promise((resolve) => {
    const c = net.connect(port, "127.0.0.1");
    let got = "";
    c.on("data", (d) => (got += d.toString()));
    c.on("error", () => {});
    c.on("close", () => resolve(got));
    c.write(bytes);
    setTimeout(() => (c.destroy(), resolve(got)), ms);
  });
}

const upgrade = (target: string, extra = "") =>
  `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`;

async function appServer(proxy?: typeof proxyUpgrade, go2rtcUrl = "http://127.0.0.1:9") {
  const auth = new AuthStore(path.join(mkdtempSync(path.join(os.tmpdir(), "porchlight-upgrade-")), "auth.json"));
  const avery = auth.addUser("avery", "Avery", true).user;
  const token = auth.startSession(avery.id, "t");
  const server = http.createServer((_req, res) => res.end("ok"));
  server.on("upgrade", createUpgradeHandler({ session: (req) => auth.session(readCookie(req.headers.cookie)), canWatch: (u, src) => !!u && src === "yard", originOk, go2rtcUrl, proxy }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as AddressInfo).port, cookie: `porchlight_session=${token}` };
}

describe("live-view upgrade handler (HTTP-1)", () => {
  it("a bad cookie escape is no session, not a crash", async () => {
    expect(readCookie("porchlight_session=%E0")).toBeUndefined();
    expect(readCookie("x=%E0; porchlight_session=ok%20")).toBe("ok ");
    const s = await appServer();
    try {
      expect(await raw(s.port, upgrade("/go2rtc/api/ws?src=yard", "Cookie: porchlight_session=%E0\r\n"))).toMatch(/^HTTP\/1\.1 401/);
      // the server is still up and answering
      expect(await (await fetch(`http://127.0.0.1:${s.port}/`)).text()).toBe("ok");
    } finally {
      s.server.close();
    }
  });

  it("anything the checks throw answers 400 and closes, and the server stays up", async () => {
    const server = http.createServer((_req, res) => res.end("ok"));
    server.on("upgrade", createUpgradeHandler({ session: () => { throw new URIError("URI malformed"); }, canWatch: () => true, originOk, go2rtcUrl: "http://127.0.0.1:9" }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      expect(await raw(port, upgrade("/go2rtc/api/ws?src=yard"))).toMatch(/^HTTP\/1\.1 400/);
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("ok");
    } finally {
      server.close();
    }
  });

  it("checks the session and stream, and only the exact live-view path is proxied", async () => {
    const seen: string[] = [];
    const s = await appServer((_t, _req, socket, _head, p) => (seen.push(p), socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n")));
    try {
      expect(await raw(s.port, upgrade("/go2rtc/api/ws?src=yard"))).toMatch(/^HTTP\/1\.1 401/);
      expect(await raw(s.port, upgrade("/go2rtc/api/ws?src=kitchen", `Cookie: ${s.cookie}\r\n`))).toMatch(/^HTTP\/1\.1 404/);
      expect(await raw(s.port, upgrade("/go2rtc/api/wsx?src=yard", `Cookie: ${s.cookie}\r\n`))).toBe("");
      expect(await raw(s.port, upgrade("/go2rtc/api/config?src=yard", `Cookie: ${s.cookie}\r\n`))).toBe("");
      expect(await raw(s.port, upgrade("/go2rtc/api/ws?src=yard", `Cookie: ${s.cookie}\r\n`))).toMatch(/^HTTP\/1\.1 101/);
      expect(seen).toEqual(["/api/ws?src=yard"]);
      // only the checked stream goes on to go2rtc: no second src, no go2rtc parameters from the browser (public review 2.5)
      expect(await raw(s.port, upgrade("/go2rtc/api/ws?src=yard&src=kitchen&backchannel=1&media=audio", `Cookie: ${s.cookie}\r\n`))).toMatch(/^HTTP\/1\.1 101/);
      expect(seen[1]).toBe("/api/ws?src=yard");
    } finally {
      s.server.close();
    }
  });

  it("refuses a socket opened by another site's page, even with the cookie (HTTP-3)", async () => {
    const seen: string[] = [];
    const s = await appServer((_t, _req, socket, _head, p) => (seen.push(p), socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n")));
    const ws = (origin: string, host = "x") => raw(s.port, upgrade("/go2rtc/api/ws?src=yard", `Cookie: ${s.cookie}\r\nOrigin: ${origin}\r\n`).replace("Host: x", `Host: ${host}`));
    try {
      // a sibling app on the same site (SameSite=Lax sends the cookie), a sandboxed frame, a look-alike host
      expect(await ws("https://pdf.example.com")).toMatch(/^HTTP\/1\.1 403/);
      expect(await ws("null")).toMatch(/^HTTP\/1\.1 403/);
      expect(await ws("https://porchlight.example.com.evil.net")).toMatch(/^HTTP\/1\.1 403/);
      expect(seen).toEqual([]);
      // our public address, and the LAN address the request itself went to
      expect(await ws("https://porchlight.example.com")).toMatch(/^HTTP\/1\.1 101/);
      expect(await ws("http://10.0.0.40:8090", "10.0.0.40:8090")).toMatch(/^HTTP\/1\.1 101/);
      expect(seen).toHaveLength(2);
    } finally {
      s.server.close();
    }
  });
});

describe("live-view proxy never pipes before go2rtc accepts (SEC-2)", () => {
  /** Stand-in for go2rtc that refuses every upgrade with 400 and, like Go's server, keeps reading requests. */
  async function refusing() {
    const requests: string[] = [];
    const go2rtc = net.createServer((c) => {
      let buf = "";
      c.on("data", (d) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf("\r\n\r\n")) >= 0) {
          requests.push(buf.slice(0, buf.indexOf("\r\n")));
          buf = buf.slice(i + 4);
          c.write(requests.length === 1 ? "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n" : "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nSECRET");
        }
      });
      c.on("error", () => {});
    });
    await new Promise<void>((r) => go2rtc.listen(0, "127.0.0.1", r));
    return { go2rtc, requests, url: `http://127.0.0.1:${(go2rtc.address() as AddressInfo).port}` };
  }

  it("a refused upgrade ends both sockets: a request pipelined behind it never reaches go2rtc", async () => {
    const g = await refusing();
    const s = await appServer(undefined, g.url);
    try {
      const bad = upgrade("/go2rtc/api/ws?src=yard", `Cookie: ${s.cookie}\r\n`).replace("Sec-WebSocket-Version: 13", "Sec-WebSocket-Version: 99");
      const got = await raw(s.port, bad + "GET /api/config HTTP/1.1\r\nHost: x\r\n\r\n", 800);
      expect(got).toMatch(/^HTTP\/1\.1 502/);
      expect(got).not.toContain("SECRET");
      expect(g.requests).toEqual(["GET /api/ws?src=yard HTTP/1.1"]);
    } finally {
      s.server.close();
      g.go2rtc.close();
    }
  });

  it("the same when the smuggled request comes later on the open connection", async () => {
    const g = await refusing();
    const s = await appServer(undefined, g.url);
    try {
      const c = net.connect(s.port, "127.0.0.1");
      let got = "";
      c.on("data", (d) => (got += d.toString()));
      c.on("error", () => {});
      c.write(upgrade("/go2rtc/api/ws?src=yard", `Cookie: ${s.cookie}\r\n`).replace("Sec-WebSocket-Version: 13", "Sec-WebSocket-Version: 99"));
      await new Promise((r) => setTimeout(r, 200));
      if (!c.destroyed) c.write("POST /api/restart HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n");
      await new Promise((r) => setTimeout(r, 200));
      c.destroy();
      expect(got).toMatch(/^HTTP\/1\.1 502/);
      expect(g.requests).toEqual(["GET /api/ws?src=yard HTTP/1.1"]);
    } finally {
      s.server.close();
      g.go2rtc.close();
    }
  });
});
