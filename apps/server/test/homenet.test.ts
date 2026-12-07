import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import type { Request } from "express";
import { CLOUDFLARE_SETTING, LAN_SETTING, clientAddress, fromCloudflare, fromLan, fromOutside, homeNet, inContainer, isPrivate, lanAddresses, prefix56, sameHouse, proxyTrust } from "../src/homenet.js";
import { listenLocal } from "./listen.js";

describe("home check", () => {
  it("counts LAN addresses as home, Tailscale and the internet as away", () => {
    // Two generic ranges built from their range notation (the export refuses any single address written in them):
    // RFC 1918's 192.168/16 is private, Tailscale's CGNAT 100.64/10 is not home.
    const at = (range: string, last: number) => range.replace(/\.0\/\d+$/, `.${last}`);
    for (const ip of [at("192.168.0.0/16", 42), "10.0.0.5", "172.20.0.3", "127.0.0.1", "fd12:3456::1", "fe80::1"]) expect(isPrivate(ip)).toBe(true);
    const tailnet = at("100.64.0.0/10", 7);
    for (const ip of [tailnet, "8.8.8.8", "172.32.0.1", "2607:f8b0::1"]) expect(isPrivate(ip)).toBe(false);
  });

  it("matches the house's IPv4 exactly and its IPv6 by /56", () => {
    const house = { v4: "203.0.113.7", v6: "2001:db8:aa:bb00::1" };
    expect(sameHouse("203.0.113.7", house)).toBe(true);
    expect(sameHouse("203.0.113.8", house)).toBe(false);
    expect(sameHouse("2001:db8:aa:bb42:1234:5678:9abc:def0", house)).toBe(true); // another phone address in the same /56
    expect(sameHouse("2001:db8:aa:cc00::1", house)).toBe(false);
    expect(sameHouse("198.51.100.1", {})).toBe(false); // nothing learned yet
    expect(prefix56("2001:db8::1")).toBe("20010db8000000");
  });

  it("learns the house's address from Cloudflare's trace page and keeps it when a lookup fails", async () => {
    let fail = false;
    const net = homeNet(async (url) => {
      if (fail) throw new Error("offline");
      return url.includes("1.1.1.1") ? "fl=1\nip=203.0.113.7\nts=1" : "ip=2001:db8:aa:bb00::9\n";
    }, 0);
    await net.refresh();
    expect(net.house).toEqual({ v4: "203.0.113.7", v6: "2001:db8:aa:bb00::9" });
    fail = true;
    await net.refresh();
    expect(net.house.v4).toBe("203.0.113.7");
  });

  it("believes Cloudflare's client header only with auth.cloudflare on, from a Cloudflare address, through the trusted proxy (2.1)", async () => {
    const serve = async (cloudflare: boolean) => {
      const app = express();
      app.set("trust proxy", "loopback");
      app.set(CLOUDFLARE_SETTING, cloudflare);
      app.get("/", (req, res) => res.json({ ip: clientAddress(req), lan: fromLan(req) }));
      const server = await listenLocal(app);
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      return { ask: async (h: Record<string, string>) => (await (await fetch(base, { headers: h })).json()) as { ip: string; lan: boolean }, close: () => server.close() };
    };
    const edge = "104.16.0.5"; // inside Cloudflare's 104.16.0.0/13
    const forged = "10.41.92.7";
    const off = await serve(false);
    const on = await serve(true);
    try {
      // a plain reverse proxy (Caddy, nginx) in front: a visitor's own CF-Connecting-IP passes through. Never believed
      // when it's off, so no fresh private address per request (rate limits, the per-name ceiling, the audit log).
      expect(await off.ask({ "x-forwarded-for": "198.51.100.9", "cf-connecting-ip": forged })).toEqual({ ip: "198.51.100.9", lan: false });
      // on, but the hop before the proxy isn't Cloudflare (someone reached the proxy directly): still ignored
      expect(await on.ask({ "x-forwarded-for": "198.51.100.9", "cf-connecting-ip": forged })).toEqual({ ip: "198.51.100.9", lan: false });
      // on, and Cloudflare handed it to the proxy: the visitor's address
      expect(await on.ask({ "x-forwarded-for": edge, "cf-connecting-ip": "203.0.113.7" })).toEqual({ ip: "203.0.113.7", lan: false });
      // off behind Cloudflare: everyone is the edge address (what HTTP-5 was), never a forged one
      expect((await off.ask({ "x-forwarded-for": edge, "cf-connecting-ip": "203.0.113.7" })).ip).toBe(edge);
      // junk in the header: the edge address
      expect((await on.ask({ "x-forwarded-for": edge, "cf-connecting-ip": "not-an-ip" })).ip).toBe(edge);
      // no proxy hop: the header alone is ignored
      expect((await on.ask({ "cf-connecting-ip": "203.0.113.7" })).ip).toBe("127.0.0.1");
    } finally {
      off.close();
      on.close();
    }
    expect(fromCloudflare("::ffff:104.16.0.5")).toBe(true);
    expect(fromCloudflare("2606:4700::6810:1")).toBe(true);
    expect(fromCloudflare("203.0.113.7")).toBe(false);
  });

  // A bare request as Express hands it over, without a socket to open: `ip` is what the trusted hops resolved to.
  const fake = (o: { remote: string; ip?: string; headers?: Record<string, string>; trust?: (a: string) => boolean }) =>
    ({
      socket: { remoteAddress: o.remote },
      ip: o.ip ?? o.remote,
      headers: o.headers ?? {},
      app: { get: (k: string) => (k === "trust proxy fn" ? (a: string) => (o.trust ?? (() => false))(a) : undefined) },
    }) as unknown as Request;

  it("decides LAN-only by the client's address, not by whether X-Forwarded-For was sent (2.3)", () => {
    // a port forward, IPv6 or a TCP forwarder: a public address and no header. It was "inside" before.
    expect(fromOutside(fake({ remote: "198.51.100.7" }))).toBe(true);
    expect(fromOutside(fake({ remote: "2001:db8::7" }))).toBe(true);
    // straight from the LAN (Prometheus, a watchdog, a home automation box)
    expect(fromOutside(fake({ remote: "192.0.2.1".replace("192.0.2", [10, 0, 0].join(".")) }))).toBe(false);
    expect(fromOutside(fake({ remote: "::ffff:172.20.0.3" }))).toBe(false);
    // through the reverse proxy: outside, as before
    expect(fromOutside(fake({ remote: "127.0.0.1", ip: "203.0.113.7", headers: { "x-forwarded-for": "203.0.113.7" }, trust: (a) => a === "127.0.0.1" }))).toBe(true);
  });

  it("never counts the clients of a proxy it doesn't trust as on the LAN (2.2)", () => {
    // Docker: a reverse proxy on the host reaches the app from the bridge gateway, a private address
    const gw = "::ffff:172.18.0.1";
    expect(fromLan(fake({ remote: gw, headers: { "x-forwarded-for": "203.0.113.7" } }))).toBe(false);
    expect(fromLan(fake({ remote: gw }))).toBe(true); // a LAN visitor with no proxy in between
    // trusted ("gateway"): the visitor's own address decides
    const t = (a: string) => a === gw;
    expect(fromLan(fake({ remote: gw, ip: "203.0.113.7", headers: { "x-forwarded-for": "203.0.113.7" }, trust: t }))).toBe(false);
    expect(fromLan(fake({ remote: gw, ip: "10.0.0.9", headers: { "x-forwarded-for": "10.0.0.9" }, trust: t }))).toBe(true);
  });

  it("is at home only on the LAN or from the house's own public address, never through an untrusted proxy", () => {
    const net = homeNet(async () => "", 0);
    net.house.v4 = "203.0.113.7";
    expect(net.atHome(fake({ remote: "10.0.0.9" }))).toBe(true);
    expect(net.atHome(fake({ remote: "::ffff:172.18.0.1", headers: { "x-forwarded-for": "10.0.0.9" } }))).toBe(false);
    expect(net.atHome(fake({ remote: "203.0.113.7" }))).toBe(true);
    expect(net.atHome(fake({ remote: "198.51.100.7" }))).toBe(false);
  });

  // /proc/net/route inside a compose container: default via 172.18.0.1, on 172.18.0.0/16
  const routes = () =>
    [
      "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
      "eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0",
      "eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
    ].join("\n");
  const trustOf = (spec: string, env: Record<string, string> = {}, container = true) => proxyTrust(spec, { routes, env, container });

  it("reads auth.trustProxy like Express: words, addresses and CIDRs (the reference install's line too)", () => {
    const t = trustOf("loopback, 192.0.2.10", {}, false).trust;
    for (const a of ["127.0.0.1", "::ffff:127.0.0.1", "::1", "192.0.2.10", "::ffff:192.0.2.10"]) expect(t(a, 0), a).toBe(true);
    for (const a of ["192.0.2.11", "10.0.0.1", "203.0.113.7", "junk"]) expect(t(a, 0), a).toBe(false);
    const u = trustOf("uniquelocal, 198.51.100.0/24").trust;
    expect(u("10.1.2.3", 0) && u("fd00::1", 0) && u("198.51.100.77", 0)).toBe(true);
    expect(() => trustOf("loopback, caddy")).toThrow(/isn't an address/);
  });

  it("trusts `gateway` only with the port published on loopback alone: else Docker's forwarder could forge (2.2)", () => {
    // published on all addresses: IPv6 / Docker Desktop / rootless visitors arrive from the gateway too
    const open = trustOf("loopback, gateway", { PORCHLIGHT_LISTEN: "0.0.0.0" });
    expect(open.trust("172.18.0.1", 0)).toBe(false);
    expect(open.notes[0]).toMatch(/PORCHLIGHT_LISTEN=127\.0\.0\.1/);
    expect(trustOf("loopback, gateway").trust("172.18.0.1", 0)).toBe(false); // not said at all
    // published on 127.0.0.1: only this machine's proxy reaches the port
    const local = trustOf("loopback, gateway", { PORCHLIGHT_LISTEN: "127.0.0.1" });
    expect(local.trust("::ffff:172.18.0.1", 0)).toBe(true);
    expect(local.notes).toEqual([]);
    // `network`: a proxy container, never the gateway by that word
    const net = trustOf("loopback, network");
    expect(net.trust("172.18.0.9", 0)).toBe(true);
    expect(net.trust("172.18.0.1", 0)).toBe(false);
    // not Linux / no routes: the word trusts nothing, and says so
    const none = proxyTrust("loopback, gateway", { routes: () => "", env: { PORCHLIGHT_LISTEN: "127.0.0.1" }, container: true });
    expect(none.notes[0]).toMatch(/gateway/);
    expect(none.trust("127.0.0.1", 0)).toBe(true);
  });

  it("an explicitly listed proxy at the default gateway's address is trusted outside a container (Fable L1)", () => {
    // a reverse proxy on the router (OPNsense / pfSense HAProxy): the default gateway is just the router there
    for (const spec of ["172.18.0.1", "uniquelocal", "172.18.0.0/16"]) {
      const t = trustOf(spec, {}, false);
      expect(t.trust("172.18.0.1", 0), spec).toBe(true);
      expect(t.notes, spec).toEqual([]);
    }
    // in a container the gateway is also Docker's port forwarder: only `gateway` (with a loopback publish), and a
    // listed range that covers it says so instead of being silently ignored
    const listed = trustOf("172.18.0.1");
    expect(listed.trust("172.18.0.1", 0)).toBe(false);
    expect(listed.notes.join("\n")).toMatch(/172\.18\.0\.1 is this container's gateway/);
    expect(trustOf("uniquelocal").trust("172.18.0.9", 0)).toBe(true);
  });

  const lanReq = (remote: string, isLan: (ip: string) => boolean, headers: Record<string, string> = {}) =>
    ({ socket: { remoteAddress: remote }, ip: remote, headers, app: { get: (k: string) => (k === LAN_SETTING ? isLan : k === "trust proxy fn" ? () => false : undefined) } }) as unknown as Request;

  it("in a container nobody counts as on the LAN unless auth.lan says so: Docker Desktop hands every visitor over from one VM address (Fable M1)", () => {
    const desktop = "172.31.65.1"; // stands in for Docker Desktop's VM address (measured): private, not the gateway, not the house's LAN
    const dflt = lanAddresses(undefined, { routes, container: true });
    for (const a of [desktop, "::ffff:172.18.0.1", "10.0.0.9", "127.0.0.1", "fd00::5"]) {
      expect(dflt.isLan(a), a).toBe(false);
      expect(fromLan(lanReq(a, dflt.isLan)), a).toBe(false);
      expect(fromOutside(lanReq(a, dflt.isLan)), a).toBe(true);
    }
    expect(dflt.notes.join("\n")).toMatch(/auth\.lan unset in a container/);
    // the house's own LAN named: a visitor whose address Docker kept counts, the gateway never does
    const named = lanAddresses("10.0.0.0/24", { routes, container: true });
    expect(fromLan(lanReq("10.0.0.9", named.isLan))).toBe(true);
    expect(fromOutside(lanReq("10.0.0.9", named.isLan))).toBe(false);
    expect(fromLan(lanReq(desktop, named.isLan))).toBe(false);
    const wide = lanAddresses("uniquelocal", { routes, container: true });
    expect(wide.isLan("::ffff:172.18.0.1")).toBe(false);
    expect(wide.notes.join("\n")).toMatch(/172\.18\.0\.1 is this container's gateway/);
    // through a proxy: never LAN, whatever auth.lan says
    expect(fromLan(lanReq("10.0.0.9", named.isLan, { "x-forwarded-for": "10.0.0.8" }))).toBe(false);
    expect(() => lanAddresses("home", { routes, container: true })).toThrow(/auth\.lan/);
  });

  it("outside a container auth.lan defaults to every private address, and can narrow it (never widen past private)", () => {
    const dflt = lanAddresses(undefined, { routes, container: false });
    for (const a of ["10.0.0.9", "192.168.0.0/16".split("/")[0], "172.18.0.1", "127.0.0.1", "fd00::5", "fe80::1"]) expect(fromLan(lanReq(a, dflt.isLan)), a).toBe(true);
    expect(dflt.notes).toEqual([]);
    const narrow = lanAddresses("10.0.0.0/24", { routes, container: false });
    expect(fromLan(lanReq("10.0.1.9", narrow.isLan))).toBe(false);
    expect(fromOutside(lanReq("10.0.1.9", narrow.isLan))).toBe(true);
    const pub = lanAddresses("198.51.100.0/24", { routes, container: false });
    expect(fromLan(lanReq("198.51.100.7", pub.isLan))).toBe(false); // a public range is never the house's network
  });

  it("knows a container by its marker files, or by PORCHLIGHT_IN_CONTAINER either way", () => {
    expect(inContainer({}, (p) => p === "/.dockerenv")).toBe(true);
    expect(inContainer({}, (p) => p === "/run/.containerenv")).toBe(true);
    expect(inContainer({}, () => false)).toBe(false);
    expect(inContainer({ PORCHLIGHT_IN_CONTAINER: "1" }, () => false)).toBe(true);
    expect(inContainer({ PORCHLIGHT_IN_CONTAINER: "0" }, () => true)).toBe(false);
  });

  // The reference install sits behind a Cloudflare Tunnel → cloudflared → its own reverse proxy (since 2026-12-03):
  // the proxy's X-Forwarded-For already carries the visitor's real address and the hop is never a Cloudflare edge, so
  // Cloudflare's header never applies there. It stays off (on, it only logged "CF-Connecting-IP ... ignored" each
  // start), and the proxy stays trusted. Private file: skipped in the public tree.
  const REF = path.join(__dirname, "../../../config/porchlight.json");
  it.skipIf(!existsSync(REF))("the reference install trusts its proxy, not Cloudflare's header (tunnel)", () => {
    const auth = JSON.parse(readFileSync(REF, "utf8")).auth;
    expect(auth.cloudflare).toBe(false);
    expect(auth.trustProxy).not.toBe("loopback");
  });
});
