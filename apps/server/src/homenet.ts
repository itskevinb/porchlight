import type { Request } from "express";
import { existsSync, readFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";

// "Is this phone at home?", for the Now page's Auto tiles (live video at home, snapshots away). iPhone Safari has no
// navigator.connection, so the app can't tell Wi-Fi from cellular itself; the server can tell whether the request came
// from the house. At home it arrives either straight from the LAN (a private address) or through Cloudflare from the
// house's own public address, which this install learns from Cloudflare's trace page (the same way out of the house).
//
// The client address (clientAddress) is more than a display choice: every rate limit, the per-name sign-in ceiling
// (waived on the LAN), the LAN-only routes and API keys, and the audit log hang on it. So a header only counts when the
// hop that sent it is one we trust: X-Forwarded-For from auth.trustProxy (Express), and Cloudflare's CF-Connecting-IP
// only with auth.cloudflare on AND from one of Cloudflare's own addresses as seen through that proxy. Any other proxy
// (Caddy, nginx, Traefik on their own) passes a client's CF-Connecting-IP through untouched: believing it let anyone
// pick a fresh private address per request (public review 2.1).

export interface HomeNet {
  atHome(req: Request): boolean;
}

/** The app setting (app.set) that holds auth.cloudflare, so clientAddress needs only the request. */
export const CLOUDFLARE_SETTING = "porchlight cloudflare";

// Cloudflare's edge addresses, from https://www.cloudflare.com/ips-v4 and /ips-v6 (checked 2026-12-03). Cloudflare
// rarely adds one; a request from a new range just counts as from that edge address (rate limits per edge, "away"),
// and the app logs it once (app.ts), so this list gets updated rather than an attacker getting in.
export const CLOUDFLARE_RANGES = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
  "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];
const cloudflare = new BlockList();
for (const r of CLOUDFLARE_RANGES) {
  const [net, bits] = r.split("/");
  cloudflare.addSubnet(net, Number(bits), isIP(net) === 6 ? "ipv6" : "ipv4");
}

const bare = (ip: string) => ip.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");

/** One of Cloudflare's edge addresses. */
export function fromCloudflare(ip: string): boolean {
  const a = bare(ip);
  const v = isIP(a);
  return v !== 0 && cloudflare.check(a, v === 6 ? "ipv6" : "ipv4");
}

/**
 * The client's address from what the trusted hop said. `peer`: the address the trusted proxies handed over (req.ip,
 * or the socket's for a bare request). Cloudflare's header replaces it only when it is on and the peer is Cloudflare.
 */
export function pickClient(peer: string, cfHeader: unknown, cloudflareOn: boolean): string {
  const p = bare(peer);
  if (cloudflareOn && typeof cfHeader === "string" && fromCloudflare(p)) {
    const cf = bare(cfHeader);
    if (isIP(cf)) return cf;
  }
  return p;
}

/** The client's address: req.ip after auth.trustProxy, or Cloudflare's header under the rules above. */
export function clientAddress(req: Request): string {
  const viaProxy = req.ip !== req.socket.remoteAddress; // a trusted proxy's X-Forwarded-For moved req.ip off the socket
  const on = viaProxy && !!req.app?.get(CLOUDFLARE_SETTING);
  return pickClient(req.ip ?? "", req.headers["cf-connecting-ip"], on);
}

/**
 * Came through a proxy we don't see past: an X-Forwarded-For from a hop auth.trustProxy doesn't list. Every client of
 * that proxy shows up as the proxy's own (usually private) address, so none of them counts as on the LAN.
 */
function untrustedProxy(req: Request): boolean {
  if (!req.headers["x-forwarded-for"]) return false;
  const trust = req.app?.get("trust proxy fn") as ((addr: string, i: number) => boolean) | undefined;
  return trust ? !trust(req.socket.remoteAddress ?? "", 0) : req.ip === req.socket.remoteAddress;
}

/**
 * On the house's network by address: private, and inside auth.lan (lanAddresses). Without the app setting (no app, a
 * bare request in a test), every private address.
 */
const onLan = (req: Request, ip: string) => {
  const lan = req.app?.get(LAN_SETTING) as ((ip: string) => boolean) | undefined;
  return isPrivate(ip) && (lan ? lan(ip) : true);
};

/** On the house's network: a client address auth.lan counts, not behind a proxy we can't see past. */
export function fromLan(req: Request): boolean {
  return onLan(req, clientAddress(req)) && !untrustedProxy(req);
}

/**
 * From outside the house, for the LAN-only routes (/metrics, /api/health) and API keys without `remote`: anything that
 * came through a proxy (X-Forwarded-For: the reverse proxy is the way in from outside), or from a client address that
 * auth.lan doesn't count (a port forward, IPv6, a plain TCP forwarder, any visitor in a container by default).
 */
export function fromOutside(req: Request): boolean {
  return !!req.headers["x-forwarded-for"] || !onLan(req, clientAddress(req));
}

/** LAN addresses: RFC 1918, loopback, IPv6 unique-local and link-local. Tailscale's 100.64/10 is not home. */
export function isPrivate(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (isIP(ip) === 6) return /^(::1$|f[cd]|fe[89ab])/i.test(ip);
  return false;
}

/** The first 56 bits of an IPv6 address (a home's delegated prefix is /56 or longer), as 14 hex digits. */
export function prefix56(ip: string): string | null {
  if (isIP(ip) !== 6) return null;
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  return groups.slice(0, 4).map((g) => g.padStart(4, "0")).join("").slice(0, 14);
}

export function sameHouse(ip: string, house: { v4?: string; v6?: string }): boolean {
  if (isPrivate(ip)) return true;
  if (house.v4 && ip === house.v4) return true;
  const p = prefix56(ip);
  return !!p && !!house.v6 && p === prefix56(house.v6);
}

type Fetch = (url: string) => Promise<string>;
const get: Fetch = (url) => fetch(url, { signal: AbortSignal.timeout(5_000) }).then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))));

/** Cloudflare's trace page answers with this house's public address (ip=...), over IPv4 or IPv6 by the address used. */
export function homeNet(fetchText: Fetch = get, everyMs = 10 * 60_000): HomeNet & { refresh(): Promise<void>; house: { v4?: string; v6?: string } } {
  const house: { v4?: string; v6?: string } = {};
  const learn = async (url: string, family: 4 | 6) => {
    try {
      const ip = /^ip=(.+)$/m.exec(await fetchText(url))?.[1]?.trim();
      if (ip && isIP(ip) === family) house[family === 4 ? "v4" : "v6"] = ip;
    } catch {
      // no route that way (many homes have no IPv6): keep the last answer
    }
  };
  const refresh = () => Promise.all([learn("https://1.1.1.1/cdn-cgi/trace", 4), learn("https://[2606:4700:4700::1111]/cdn-cgi/trace", 6)]).then(() => {});
  if (everyMs > 0) {
    void refresh();
    setInterval(refresh, everyMs).unref(); // relative interval, never a wall-clock instant
  }
  const atHome = (req: Request) => {
    const ip = clientAddress(req);
    return isPrivate(ip) ? fromLan(req) : sameHouse(ip, house); // a private address auth.lan leaves out is not home
  };
  return { house, refresh, atHome };
}

const readRoutes = () => {
  try {
    return readFileSync("/proc/net/route", "utf8");
  } catch {
    return ""; // not Linux: the container words resolve to nothing
  }
};
const hexIp = (h: string) => [6, 4, 2, 0].map((i) => parseInt(h.slice(i, i + 2), 16)).join("."); // little-endian
const maskBits = (h: string) => [...hexIp(h).split(".")].reduce((n, o) => n + Number(o).toString(2).replace(/0/g, "").length, 0);

/** Running in a container (Docker, Podman, or said so): its gateway then stands for the host and its port forwarder. */
export function inContainer(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync): boolean {
  const said = String(env.PORCHLIGHT_IN_CONTAINER ?? "").trim();
  if (said) return !/^(0|false|no)$/i.test(said); // said either way (tests, or an image build running them)
  return exists("/.dockerenv") || exists("/run/.containerenv");
}

/** The app setting (app.set) with auth.lan's check: which private client addresses count as the house's network. */
export const LAN_SETTING = "porchlight lan";

/** Express's words for address ranges (proxy-addr's), as CIDRs. */
const WORDS: Record<string, string[]> = {
  loopback: ["127.0.0.0/8", "::1/128"],
  linklocal: ["169.254.0.0/16", "fe80::/10"],
  uniquelocal: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"],
};
const family = (ip: string) => (isIP(ip) === 6 ? "ipv6" : "ipv4");
const isLoopback = (h: string) => h === "localhost" || /^127\./.test(h) || h === "::1" || h === "[::1]";

type Row = string[];
const routeRows = (routes: () => string): Row[] =>
  routes()
    .split("\n")
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((c) => c.length >= 8 && /^[0-9A-F]{8}$/i.test(c[1]) && /^[0-9A-F]{8}$/i.test(c[2]) && /^[0-9A-F]{8}$/i.test(c[7]));
const defaultGateways = (rows: Row[]) => [...new Set(rows.filter((c) => c[1] === "00000000" && c[2] !== "00000000").map((c) => hexIp(c[2])))];

/** An address or CIDR from a setting, into `list`; false when it is neither. */
function addRange(list: BlockList, word: string): boolean {
  const [net, bits] = word.split("/");
  const v = isIP(net);
  const n = bits === undefined ? (v === 6 ? 128 : 32) : Number(bits);
  if (!v || !/^\d*$/.test(bits ?? "") || !Number.isInteger(n) || n < 0 || n > (v === 6 ? 128 : 32)) return false;
  list.addSubnet(net, n, family(net));
  return true;
}

export interface ProxyTrust {
  /** Express's "trust proxy" function: is the hop at this address one of ours? */
  trust: (addr: string, i: number) => boolean;
  /** What the app should say at start (a word that resolved to nothing, or was refused). */
  notes: string[];
}

/**
 * auth.trustProxy (addresses, CIDRs, loopback / linklocal / uniquelocal) plus two words for containers, read from this
 * container's routing table at start:
 *   gateway  the default route's gateway: a reverse proxy on the Docker host reaches the app from there. But so does
 *            every visitor Docker's own port forwarder hands over (IPv6 clients of a port published on all addresses,
 *            rootless Docker), who could then name any address in X-Forwarded-For. So it is honoured only when the
 *            app's port is published on loopback alone (PORCHLIGHT_LISTEN=127.0.0.1 in compose's .env): then only
 *            this machine reaches it.
 *   network  the subnets the container sits on directly (a reverse proxy container), never the gateway itself.
 * In a container the gateway is trusted only through `gateway` (a range that covers it says so at start). Outside one
 * (the reference install) the default gateway is just the router: a listed address or range trusts it like any other.
 */
export function proxyTrust(
  spec: string,
  o: { routes?: () => string; env?: NodeJS.ProcessEnv; container?: boolean } = {},
): ProxyTrust {
  const env = o.env ?? process.env;
  const container = o.container ?? inContainer(env);
  const notes: string[] = [];
  const rows = routeRows(o.routes ?? readRoutes);
  const gateways = defaultGateways(rows);
  const trusted = new BlockList();
  let trustGateway = false;
  for (const word of spec.split(",").map((w) => w.trim()).filter(Boolean)) {
    if (WORDS[word]) for (const range of WORDS[word]) addRange(trusted, range);
    else if (word === "gateway") {
      if (!gateways.length) notes.push("auth.trustProxy: no default gateway found, so `gateway` trusts nothing");
      else if (!isLoopback(String(env.PORCHLIGHT_LISTEN ?? "").trim()))
        notes.push(
          "auth.trustProxy: `gateway` ignored: the app's port is open to the network, and Docker hands some visitors (IPv6, rootless) to the app from the gateway too, so they could name any address. Set PORCHLIGHT_LISTEN=127.0.0.1 in docker/.env (only this machine's proxy reaches the port) and restart",
        );
      else trustGateway = true;
    } else if (word === "network") {
      const nets = rows.filter((c) => c[1] !== "00000000" && c[2] === "00000000").map((c) => [hexIp(c[1]), maskBits(c[7])] as const);
      if (!nets.length) notes.push("auth.trustProxy: no directly connected network found, so `network` trusts nothing");
      for (const [net, bits] of nets) trusted.addSubnet(net, bits, "ipv4");
    } else if (!addRange(trusted, word)) throw new Error(`auth.trustProxy: "${word}" isn't an address, a CIDR or one of loopback, linklocal, uniquelocal, gateway, network`);
  }
  if (container && !trustGateway)
    for (const g of gateways.filter((g) => trusted.check(g, "ipv4")))
      notes.push(`auth.trustProxy: ${g} is this container's gateway, where Docker's port forwarder hands visitors over too: trusted only through \`gateway\` with PORCHLIGHT_LISTEN=127.0.0.1`);
  const trust = (addr: string) => {
    const a = bare(addr);
    if (!isIP(a)) return false;
    if (trustGateway && gateways.includes(a)) return true;
    if (container && gateways.includes(a)) return false; // the gateway only by its own word, never as part of a range
    return trusted.check(a, family(a));
  };
  return { trust, notes };
}

export interface LanAddresses {
  /** Does this (private) client address count as the house's network? */
  isLan: (ip: string) => boolean;
  notes: string[];
}

/**
 * auth.lan: which private client addresses count as the house's network (no per-name sign-in ceiling, "at home",
 * /metrics, /api/health, API keys without `remote`). Addresses, CIDRs and loopback / linklocal / uniquelocal.
 * Unset: every private address, except in a container, where none does: Docker's forwarders hand visitors over from
 * addresses that say nothing about them (the gateway; on Docker Desktop one address of its VM for everyone, the internet too),
 * so a container install names its house LAN itself. In a container the gateway never counts, listed or not.
 */
export function lanAddresses(spec: string | undefined, o: { routes?: () => string; container?: boolean } = {}): LanAddresses {
  const container = o.container ?? inContainer();
  const notes: string[] = [];
  const words = (spec ?? (container ? "" : "loopback, linklocal, uniquelocal")).split(",").map((w) => w.trim()).filter(Boolean);
  const lan = new BlockList();
  for (const word of words) {
    if (WORDS[word]) for (const range of WORDS[word]) addRange(lan, range);
    else if (!addRange(lan, word)) throw new Error(`auth.lan: "${word}" isn't an address, a CIDR or one of loopback, linklocal, uniquelocal`);
  }
  const gateways = container ? defaultGateways(routeRows(o.routes ?? readRoutes)) : [];
  for (const g of gateways.filter((g) => lan.check(g, "ipv4")))
    notes.push(`auth.lan: ${g} is this container's gateway (the host, or any visitor Docker's port forwarder hid): never counted as on the LAN`);
  if (container && spec === undefined) notes.push("auth.lan unset in a container: no visitor counts as on the house's network (docker/README.md, \"What counts as on your network\")");
  const isLan = (ip: string) => {
    const a = bare(ip);
    return !!isIP(a) && !gateways.includes(a) && lan.check(a, family(a));
  };
  return { isLan, notes };
}
