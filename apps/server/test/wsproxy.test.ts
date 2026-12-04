import { describe, expect, it } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { proxyUpgrade } from "../src/wsproxy.js";

/** Resolves once `ready()` holds: no fixed sleeps that pass or fail with the machine's load (TEST-12). */
const until = (ready: () => boolean) =>
  new Promise<void>((resolve) => {
    const check = () => (ready() ? resolve() : setTimeout(check, 5));
    check();
  });

describe("WebSocket passthrough (live view)", () => {
  it("forwards the upgrade without the session cookie, then pipes both ways", async () => {
    let seen = "";
    // stand-in for go2rtc: answer the upgrade, then echo what arrives
    const go2rtc = net.createServer((c) => {
      c.once("data", (d) => {
        seen = d.toString();
        c.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
        c.on("data", (x) => c.write(x));
      });
    });
    const app = http.createServer();
    let client: net.Socket | undefined;
    try {
      await new Promise<void>((r) => go2rtc.listen(0, "127.0.0.1", r));
      const target = new URL(`http://127.0.0.1:${(go2rtc.address() as AddressInfo).port}`);
      app.on("upgrade", (req, socket, head) => proxyUpgrade(target, req, socket, head, req.url!.replace(/^\/go2rtc/, "")));
      await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
      const port = (app.address() as AddressInfo).port;

      client = net.connect(port, "127.0.0.1");
      const got: string[] = [];
      client.on("data", (d) => got.push(d.toString()));
      client.write(
        "GET /go2rtc/api/ws?src=yard HTTP/1.1\r\nHost: porch.example\r\nCookie: session=secret\r\nOrigin: https://porch.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
      await until(() => got.join("").includes("101 Switching Protocols"));
      client.write("ping");
      await until(() => got.join("").includes("ping"));

      expect(seen).toMatch(/^GET \/api\/ws\?src=yard HTTP\/1\.1\r\n/);
      expect(seen).toContain(`Host: ${target.host}`);
      expect(seen).not.toMatch(/cookie/i);
      expect(seen).not.toMatch(/^origin:/im); // go2rtc's same-host origin check accepts a socket with none
    } finally {
      client?.destroy();
      app.close();
      go2rtc.close();
    }
  });
});
