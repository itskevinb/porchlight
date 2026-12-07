import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { BlockList, createServer, connect as tcpConnect, isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { connect as tlsConnect } from "node:tls";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Router, type Request } from "express";
import { z } from "zod";
import { adminOnly } from "./admin.js";
import { inContainer } from "./homenet.js";
import { HEARD_SOUNDS, type CameraConfig } from "./config.js";

// Cameras added from the app (Settings → Cameras), on top of the ones in config/porchlight.json.
//
// The app runs unprivileged and can't touch go2rtc, systemd or /etc, so it only writes two things:
//   <stateDir>/cameras.json               what the admin chose (no passwords), with a revision number
//   <stateDir>/camera-secrets/<id>.json   the login, only when it changed (0600)
// A root path unit sees cameras.json change and runs the apply script, which uses
// apply-cli.ts to validate everything again and write the real files: the merged /etc/porchlight/porchlight.json, the
// go2rtc streams (/etc/porchlight/go2rtc-cameras.yaml, logins as systemd credentials so go2rtc masks them in its API),
// the recorder env files; then it restarts only what changed and reports in <stateDir>/apply-status.json.
//
// Only go2rtc ever connects to a camera (CLAUDE.md hard rule 1). The one exception is "Test", which runs ffprobe
// against a camera go2rtc doesn't know yet (refused for an address go2rtc already uses, so never a second client).

export const ID = /^[a-z][a-z0-9_]{0,31}$/;
export const LABELS = ["person", "car", "dog", "cat", "animal"] as const;
const HEARD = HEARD_SOUNDS;
const NOTIFY_LABELS = ["person", "car", "package", ...HEARD] as const;
const isHeardLabel = (l: string) => (HEARD as readonly string[]).includes(l);

/** Phone alert labels as the camera gets them: what it sees only with detection on, a sound only while it's listened for. */
function notifyOf(notify: readonly string[], detectOn: boolean, sounds: readonly string[]): string[] {
  return notify.filter((l) => (isHeardLabel(l) ? sounds.includes(l) : detectOn));
}

// rtsp(s)://host[:port]/path?query, nothing go2rtc or YAML would read as syntax: no #, $, quotes, braces, spaces.
const SAFE_URL = /^rtsps?:\/\/[A-Za-z0-9.\-[\]:]+(\/[A-Za-z0-9._~!&'()*+,;=:@%/?-]*)?$/;

/** A stream address without its login: rtsp://host:port/path?query. Throws on anything else. */
export function cleanUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error("That isn't a stream address (rtsp://…)");
  }
  if (u.protocol !== "rtsp:" && u.protocol !== "rtsps:") throw new Error("The address must start with rtsp:// or rtsps://");
  if (!u.hostname) throw new Error("The address has no camera host");
  if (u.hash) throw new Error("The address can't contain #");
  const out = `${u.protocol}//${u.host}${u.pathname === "/" && !u.search ? "" : u.pathname}${u.search}`;
  if (!SAFE_URL.test(out)) throw new Error("The address has characters a stream address can't have");
  return out;
}

/** Host of a stream address (for the "go2rtc already connects to it" check), normalised by normHost. */
export function hostOf(url: string): string | null {
  try {
    return normHost(new URL(url).hostname);
  } catch {
    return null;
  }
}

/**
 * One spelling per address, so rule 1's check can't be sidestepped by writing the same camera another way (SEC-12):
 * lower case, no brackets or trailing dot, IPv4 in dotted form whatever the notation (0xc0000252, 3221226066, 192.0.594:
 * rtsp isn't a "special" URL scheme, so its URLs keep the host as typed; an http URL's parser normalises it) and an
 * IPv4-mapped IPv6 address as its IPv4. Ports don't count: a second client is a second client on any port.
 */
export function normHost(raw: string): string | null {
  let h = raw.trim().toLowerCase().replace(/\.$/, "");
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (!h) return null;
  try {
    h = new URL(`http://${isIP(h) === 6 ? `[${h}]` : h}/`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    /* not a host an http URL takes: compare it as typed */
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (mapped) {
    const [a, b] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
    h = [a >> 8, a & 255, b >> 8, b & 255].join(".");
  }
  return h || null;
}

const dnsAll = async (h: string) => (await lookup(h, { all: true })).map((a) => a.address);

/** A host and every address it resolves to now (2 s at most; a name that doesn't resolve stays as itself). */
export async function hostAddresses(host: string, resolve: (h: string) => Promise<string[]> = dnsAll): Promise<Set<string>> {
  const out = new Set([host]);
  if (isIP(host)) return out;
  let timer: NodeJS.Timeout | undefined;
  const addrs = await Promise.race([
    resolve(host).catch(() => [] as string[]),
    new Promise<string[]>((r) => (timer = setTimeout(() => r([]), 2000))),
  ]).finally(() => clearTimeout(timer));
  for (const a of addrs) {
    const n = normHost(a);
    if (n) out.add(n);
  }
  return out;
}

/** Hosts go2rtc reads in a go2rtc.yaml, with a stream that reads each (rtsp sources only: exec and ffmpeg ones read the restream). */
export function yamlHosts(yaml: string): Map<string, string> {
  const out = new Map<string, string>();
  let inStreams = false;
  let stream = "";
  for (const line of yaml.split("\n")) {
    if (/^\S/.test(line)) inStreams = /^streams:\s*(#.*)?$/.test(line);
    else if (inStreams) {
      const m = /^ {2}([A-Za-z0-9_]+):/.exec(line);
      if (m) stream = m[1];
      const u = /^\s+-\s+"?(rtsps?:\/\/[^"\s]+)/.exec(line);
      const h = u ? hostOf(u[1].replace(/\$\{[^}]*\}/g, "x")) : null;
      if (h && !out.has(h)) out.set(h, stream);
    }
  }
  return out;
}

/**
 * Rule 1, root side (DEPLOY-4): an added camera may not use a host the base go2rtc streams read, nor one another added
 * camera uses. Its own main and sub may share a host (a Dahua's two streams). Throws on the first clash.
 */
export function checkHosts(added: Added[], baseHosts: Map<string, string>) {
  const owner = new Map<string, string>();
  for (const a of added) {
    for (const url of [a.main, a.sub]) {
      const h = url ? hostOf(url) : null;
      if (!h) continue;
      const why = blockedName(h);
      if (why) throw new Error(`camera ${a.id}: ${why}`);
      if (baseHosts.has(h)) throw new Error(`camera ${a.id}: go2rtc already reads ${h} (stream ${baseHosts.get(h)})`);
      const o = owner.get(h);
      if (o && o !== a.id) throw new Error(`camera ${a.id}: camera ${o} already uses ${h}`);
      owner.set(h, a.id);
    }
  }
}

// ---------- where a camera may be (public review 2.4) ----------
// A camera address is typed by an admin, then dialled by ffprobe (Test) and go2rtc (for good). Neither may be pointed
// at Porchlight's own services (go2rtc's API and restream, search, the app) or the cloud's metadata address: that is a
// way to reach what only this machine should. Names: the compose services and the usual local names. Addresses:
// this machine, loopback, link-local (the metadata service lives there), multicast, carrier-grade NAT and the cloud
// metadata addresses;
// and in a container, the container's own network (the other Porchlight containers; cameras are never on it).

const SERVICE_NAMES = new Set(["models", "go2rtc", "app", "recorder", "detect", "sound", "heard", "aim", "search", "localhost", "host.docker.internal", "gateway.docker.internal", "metadata", "metadata.google.internal"]);
const NEVER = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) NEVER.addSubnet(net, bits, "ipv4");
// Carrier-grade NAT (RFC 6598): Alibaba Cloud's metadata service lives in it, and no camera on a home network does
const [cgnat, cgnatBits] = "100.64.0.0/10".split("/");
NEVER.addSubnet(cgnat, Number(cgnatBits), "ipv4");
for (const [net, bits] of [["::", 128], ["::1", 128], ["fe80::", 10], ["ff00::", 8], ["fd00:ec2::254", 128]] as const) NEVER.addSubnet(net, bits, "ipv6");

/** This machine's own addresses, and the networks it shares with other Porchlight containers (only in a container). */
export interface LocalNet {
  addrs: string[];
  nets: string[];
}
export function localNet(container = inContainer()): LocalNet {
  const all = Object.values(networkInterfaces()).flatMap((l) => l ?? []);
  return { addrs: all.map((a) => normHost(a.address) ?? a.address), nets: container ? all.filter((a) => !a.internal && a.cidr).map((a) => a.cidr!) : [] };
}

/** Why a camera may not be at this host name, by its name alone (the root side checks this too), or null. */
export function blockedName(host: string): string | null {
  const h = normHost(host);
  if (!h) return null;
  if (SERVICE_NAMES.has(h) || h.endsWith(".localhost")) return `${host} is one of Porchlight's own services, not a camera`;
  if (isIP(h) && NEVER.check(h, isIP(h) === 6 ? "ipv6" : "ipv4")) return `${host} is a loopback, link-local or other special address, not a camera`;
  return null;
}

/** Why a camera may not be at this address (after resolving), or null. */
export function blockedAddress(ip: string, local: LocalNet): string | null {
  const a = normHost(ip);
  if (!a || !isIP(a)) return null;
  const named = blockedName(a);
  if (named) return named;
  if (local.addrs.includes(a)) return `${a} is this machine (go2rtc and the app live here), not a camera`;
  const mine = new BlockList();
  for (const c of local.nets) {
    const [net, bits] = c.split("/");
    mine.addSubnet(net, Number(bits), isIP(net) === 6 ? "ipv6" : "ipv4");
  }
  if (mine.check(a, isIP(a) === 6 ? "ipv6" : "ipv4")) return `${a} is on Porchlight's own container network, not a camera`;
  return null;
}

/**
 * Every address a camera host resolves to (2 s at most), each checked; the first is the one the Test dials, so a second
 * DNS answer can't send ffprobe somewhere else. A name that resolves nowhere fails here rather than in ffprobe.
 */
export async function pinHost(host: string, local: LocalNet, resolve: (h: string) => Promise<string[]> = dnsAll): Promise<{ address: string } | { error: string }> {
  const named = blockedName(host);
  if (named) return { error: named };
  const addrs = [...(await hostAddresses(normHost(host) ?? host, resolve))].filter((a) => isIP(a));
  if (!addrs.length) return { error: `${host} doesn't resolve to an address` };
  for (const a of addrs) {
    const why = blockedAddress(a, local);
    if (why) return { error: host === a ? why : `${host} resolves to ${a}: ${why.replace(/^\S+ /, "")}` };
  }
  return { address: addrs[0] };
}

const RTSP_PORT = { "rtsp:": 554, "rtsps:": 322 } as const;

/**
 * Could ffmpeg read a 3xx status from this word? It takes the code with atoi, so leading `+`, zeros and trailing junk
 * all pass ("+302", "0302", "302x"), and a long line or word is cut short first, so any prefix of the digits counts.
 * Both C libraries' atoi: glibc's clamps at 64 bits then keeps the low 32 bits, musl's wraps at 32.
 */
export function couldBe3xx(word: string): boolean {
  const MAX = (1n << 63n) - 1n;
  let i = 0;
  while (i < word.length && "\t\n\v\f\r ".includes(word[i])) i++;
  const neg = word[i] === "-";
  if (word[i] === "+" || word[i] === "-") i++;
  let v = 0n; // exact until it passes 64 bits, then stays past them
  let w = 0n; // modulo 2^32
  for (; i < word.length && word[i] >= "0" && word[i] <= "9"; i++) {
    const d = BigInt(word.charCodeAt(i) - 48);
    if (v <= MAX + 1n) v = v * 10n + d;
    w = (w * 10n + d) & 0xffffffffn;
    const clamped = neg ? (v > MAX + 1n ? -(MAX + 1n) : -v) : v > MAX ? MAX : v;
    for (const n of [BigInt.asIntN(32, clamped), BigInt.asIntN(32, neg ? -w : w)]) if (n >= 300n && n <= 399n) return true;
  }
  return false;
}

/** From "RTSP/" to the end of the code: longer than ffmpeg's 4 KB line can hold, so never a legitimate answer. */
const STATUS_SPAN = 4000;

/**
 * Watches a camera's answers for a status ffmpeg would read as a redirect (3xx). ffmpeg's status line: the first word
 * starts with "RTSP/", the second goes through atoi; carriage returns are dropped anywhere in a line. The line can start
 * anywhere this side can see (after a body or an interleaved packet that ffmpeg skips), so every "RTSP/" counts, and a
 * status line split across packets is held until its code is complete. Returns true once one is seen.
 */
export function redirectWatch(): (chunk: string) => boolean {
  let held = "";
  return (chunk) => {
    const text = held + chunk.replace(/\r/g, "");
    held = text.slice(-4); // "RTSP/" split across packets
    for (let k = text.indexOf("RTSP/"); k >= 0; k = text.indexOf("RTSP/", k + 1)) {
      const rest = text.slice(k);
      const nl = rest.indexOf("\n");
      const line = nl >= 0 ? rest.slice(0, nl) : rest;
      const m = /^[^ \t]*[ \t]*([^ \t]*)([ \t]?)/.exec(line)!;
      if (nl >= 0 || m[2]) {
        if (couldBe3xx(m[1])) return true;
        continue;
      }
      if (line.length > STATUS_SPAN) return true; // padding to hide the code: refuse
      held = rest; // the code isn't complete yet
      break;
    }
    return false;
  };
}

/**
 * A relay for one Test, on 127.0.0.1: ffprobe dials it, and it dials only the pinned address (TLS for rtsps, ended
 * here so the answers can be read). An RTSP redirect (3xx, read the way ffmpeg reads it) anywhere in the camera's answers ends
 * the test instead of letting ffprobe follow it to an address nobody checked. Bytes are copied by hand: streams reach a response only through
 * passthrough.ts, and this isn't one.
 */
export function rtspRelay(target: { address: string; port: number; tls: boolean; servername?: string }): Promise<{ port: number; redirected: () => boolean; close: () => void }> {
  let redirected = false;
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const up: Socket = target.tls
      ? tlsConnect({ host: target.address, port: target.port, servername: target.servername, rejectUnauthorized: false }) // ffmpeg doesn't verify either
      : tcpConnect(target.port, target.address);
    sockets.add(client).add(up);
    const redirect = redirectWatch();
    const end = () => {
      client.destroy();
      up.destroy();
    };
    const copy = (from: Socket, to: Socket, inspect: boolean) => {
      from.on("data", (d: Buffer) => {
        // every byte the camera sends, the whole test long: a redirect after a padded answer is still a redirect
        if (inspect && redirect(d.toString("latin1"))) {
          redirected = true;
          return end();
        }
        if (!to.write(d)) {
          from.pause();
          to.once("drain", () => from.resume());
        }
      });
      from.on("end", () => to.end());
      from.on("error", end);
      from.on("close", end);
    };
    copy(client, up, false);
    copy(up, client, true);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: (server.address() as { port: number }).port,
        redirected: () => redirected,
        close: () => {
          server.close();
          for (const s of sockets) s.destroy();
        },
      }),
    );
  });
}

/** ffprobe a camera at its pinned address through the relay (Test). `url` carries the login. */
export async function probePinned(url: string, address: string, run: (url: string) => Promise<ProbeResult> = (u) => ffprobe(u)): Promise<ProbeResult> {
  const u = new URL(url);
  const tls = u.protocol === "rtsps:";
  const relay = await rtspRelay({ address, port: Number(u.port) || RTSP_PORT[u.protocol as keyof typeof RTSP_PORT], tls, servername: tls && !isIP(normHost(u.hostname) ?? "") ? u.hostname : undefined });
  try {
    const login = u.username ? `${u.username}${u.password ? `:${u.password}` : ""}@` : "";
    const r = await run(`rtsp://${login}127.0.0.1:${relay.port}${u.pathname}${u.search}`);
    if (relay.redirected()) return { ok: false, error: "The camera sent Porchlight to another address (an RTSP redirect). Put that address in instead." };
    return r;
  } finally {
    relay.close();
  }
}

/** The address with its login, for ffprobe. The login is percent-encoded, so any character works in a password. */
export function withLogin(url: string, user: string, password: string): string {
  if (!user) return url;
  const auth = encodeURIComponent(user) + (password ? `:${encodeURIComponent(password)}` : "");
  return url.replace(/^(rtsps?:\/\/)/, `$1${auth}@`);
}

export const Added = z.object({
  id: z.string().regex(ID),
  name: z.string().trim().min(1).max(40),
  indoor: z.boolean(),
  note: z.string().trim().max(200).default(""), // what it covers, for Claude's prompt
  brand: z.string().max(20).default("other"),
  main: z.string().max(300).refine((s) => SAFE_URL.test(s), "bad stream address"),
  sub: z.string().max(300).refine((s) => SAFE_URL.test(s), "bad stream address").nullable().default(null),
  user: z.string().max(64).default(""),
  record: z
    .object({ mode: z.enum(["continuous", "events", "off"]), days: z.number().int().min(1).max(30), from: z.enum(["main", "sub"]) })
    .default({ mode: "continuous", days: 5, from: "main" }),
  detect: z.object({ on: z.boolean(), labels: z.array(z.enum(LABELS)).max(LABELS.length) }).default({ on: true, labels: ["person"] }),
  describe: z.boolean().default(false), // Claude checks alerts (outdoor only)
  notify: z.array(z.enum(NOTIFY_LABELS)).max(NOTIFY_LABELS.length).default([]), // phone alerts (Claude-checked when describe is on, else from the detector)
  deliveries: z.boolean().default(false), // package check: before/after frames of each visit (needs describe + record)
  faces: z.boolean().default(false), // face recognition, in the house (needs detection of people + recording)
  sound: z.boolean().default(false), // smoke / CO alarms from the camera's microphone (services/sound), in the house
  sounds: z.array(z.enum(HEARD)).max(HEARD.length).default([]), // glass breaking, dog barking (YAMNet), in the house
  probe: z.record(z.string(), z.unknown()).optional(), // what Test found, for the page
  created: z.number(),
  updated: z.number(),
});
export type Added = z.infer<typeof Added>;

/**
 * Changes made in the app to a camera from config/porchlight.json (2026-10-20). The same choices as an added camera's
 * page, layered over the config file's entry: its streams, logins and everything the page doesn't show (detection
 * thresholds, onlyInZones, the third stream, aim) stay as the file has them. Its go2rtc stream names never change:
 * Apple Home, Home Assistant and the wall panels use them.
 */
export const BaseEdit = z.object({
  name: Added.shape.name,
  indoor: z.boolean(),
  note: Added.shape.note,
  record: z.object({ mode: z.enum(["continuous", "events", "off"]), days: z.number().int().min(1).max(30) }),
  detect: Added.shape.detect,
  describe: z.boolean().default(false),
  notify: Added.shape.notify,
  deliveries: z.boolean().default(false),
  faces: z.boolean().default(false),
  sound: z.boolean().default(false),
  sounds: Added.shape.sounds,
  updated: z.number(),
});
export type BaseEdit = z.infer<typeof BaseEdit>;

export const AddedFile = z.object({
  revision: z.number().int().min(0),
  cameras: z.array(Added).max(16),
  edits: z.record(z.string().regex(ID), BaseEdit).default({}), // by config-file camera id
});
export type AddedFile = z.infer<typeof AddedFile>;

/** go2rtc stream names of an added camera. */
export const streamsOf = (a: Pick<Added, "id" | "sub">) => ({ main: a.id, sub: a.sub ? `${a.id}_sub` : null });

/** The camera as the rest of Porchlight sees it (same shape as config/porchlight.json). */
export function toCamera(a: Added): CameraConfig {
  const s = streamsOf(a);
  const small = s.sub ?? s.main;
  const describe = a.describe && !a.indoor; // indoor frames never leave the house
  const labels = a.detect.labels.length ? a.detect.labels : ["person"];
  const alertLabels = labels.filter((l) => l === "person" || l === "car");
  const notify = notifyOf(a.notify, a.detect.on, a.sounds);
  return {
    id: a.id,
    name: a.name,
    live: { tile: small, full: s.main },
    indoor: a.indoor,
    describe,
    ...(a.note ? { note: a.note } : {}),
    ...(a.record.mode !== "off"
      ? { record: { stream: a.record.from === "sub" && s.sub ? s.sub : s.main, days: a.record.days, eventsOnly: a.record.mode === "events" } }
      : {}),
    alerts: { labels: alertLabels.length ? alertLabels : ["person"] },
    onlyInZones: [],
    pauseWhenHome: [],
    deliveries: describe && a.deliveries && a.record.mode !== "off",
    faces: a.faces && a.detect.on && labels.includes("person") && a.record.mode !== "off",
    sound: a.sound,
    ...(a.sounds.length ? { sounds: { labels: a.sounds } } : {}),
    ...(notify.length ? { notify: { labels: notify } } : {}),
    ...(a.detect.on ? { detect: { stream: small, labels, maxFps: a.indoor ? 2 : 3, width: 960 } } : {}),
  };
}

type Raw = Record<string, unknown> & { id: string };
type RawRecord = { stream: string; days?: number; eventsOnly?: boolean };
type RawDetect = { stream: string; labels: string[]; thresholds?: Record<string, number> } & Record<string, unknown>;

/** What the camera page shows for a config-file camera, from its entry (an edit already applied or not). */
export function editOf(c: CameraConfig): Omit<BaseEdit, "updated"> {
  return {
    name: c.name,
    indoor: !!c.indoor,
    note: c.note ?? "",
    record: { mode: !c.record ? "off" : c.record.eventsOnly ? "events" : "continuous", days: c.record?.days ?? 5 },
    detect: { on: !!c.detect, labels: (c.detect?.labels ?? []).filter((l): l is (typeof LABELS)[number] => (LABELS as readonly string[]).includes(l)) },
    describe: !!c.describe,
    notify: (c.notify?.labels ?? []).filter((l): l is (typeof NOTIFY_LABELS)[number] => (NOTIFY_LABELS as readonly string[]).includes(l)),
    deliveries: !!c.deliveries,
    faces: !!c.faces,
    sound: !!c.sound,
    sounds: c.sounds?.labels ?? [],
  };
}

/** A config-file camera's entry with the app's edit applied (same rules as an added camera's toCamera). */
export function applyEdit(raw: Raw, e: BaseEdit): Raw {
  const out: Raw = { ...raw, name: e.name, indoor: e.indoor };
  const live = raw.live as { tile: string; full: string };
  const describe = e.describe && !e.indoor; // indoor frames never leave the house
  if (e.indoor || !e.note) delete out.note;
  else out.note = e.note;
  out.describe = describe;

  const baseRecord = raw.record as RawRecord | undefined;
  if (e.record.mode === "off") delete out.record;
  else {
    const r: RawRecord = { ...(baseRecord ?? { stream: (raw.detect as RawDetect | undefined)?.stream ?? live.full }), days: e.record.days };
    if (e.record.mode === "events") r.eventsOnly = true;
    else delete r.eventsOnly;
    out.record = r;
  }
  const recorded = e.record.mode !== "off";

  const labels = e.detect.labels.length ? e.detect.labels : ["person"];
  if (!e.detect.on) {
    delete out.detect;
  } else {
    const d = (raw.detect as RawDetect | undefined) ?? { stream: live.tile, labels, maxFps: e.indoor ? 2 : 3, width: 960 };
    out.detect = { ...d, labels };
    if (!raw.alerts) {
      // the file's alert rules (labels, zones) stay as they are; only a camera without any gets the page's default
      const alertLabels = labels.filter((l) => l === "person" || l === "car");
      out.alerts = { labels: alertLabels.length ? alertLabels : ["person"] };
    }
  }
  out.deliveries = describe && e.deliveries && recorded;
  // package pictures (deliveries.ts stay frames) aren't on the page: kept while the package check is on, else the
  // config would refuse the camera (packageFrames needs deliveries)
  if (!out.deliveries) delete out.packageFrames;
  out.faces = e.faces && e.detect.on && labels.includes("person") && recorded;
  out.sound = e.sound;
  // the file's thresholds for the sounds stay as they are
  if (e.sounds.length) out.sounds = { ...((raw.sounds as object | undefined) ?? {}), labels: e.sounds };
  else delete out.sounds;
  // Package alerts (a delivery check's push) aren't on the page: kept while the package check is on.
  const hadPackage = ((raw.notify as { labels?: string[] } | undefined)?.labels ?? []).includes("package") || e.notify.includes("package");
  const wanted = [...e.notify.filter((l) => l !== "package"), ...(out.deliveries && hadPackage ? ["package"] : [])];
  const n = [...new Set(notifyOf(wanted, e.detect.on, e.sounds))];
  if (n.length) out.notify = { ...((raw.notify as object | undefined) ?? {}), labels: n };
  else delete out.notify;
  return out;
}

/** Base config + added cameras. Added ones may not reuse a base camera's id or any base go2rtc stream name. */
export function merge<T extends { cameras: unknown[] }>(base: T, added: Added[], baseStreams: string[], edits: Record<string, BaseEdit> = {}): T {
  const ids = new Set((base.cameras as { id: string }[]).map((c) => c.id));
  const taken = new Set([...ids, ...baseStreams]);
  // Every added camera's id and sub stream are go2rtc stream names too: `garage` (with a sub) next to `garage_sub`
  // would be one YAML key twice. slug() avoids that in the app; root checks again (DEPLOY-11).
  const seen = new Set<string>();
  for (const a of added) {
    const s = streamsOf(a);
    if (taken.has(a.id) || seen.has(a.id)) throw new Error(`camera id ${a.id} is already used`);
    seen.add(a.id);
    if (s.sub && (taken.has(s.sub) || seen.has(s.sub))) throw new Error(`stream ${s.sub} is already used`);
    if (s.sub) seen.add(s.sub);
  }
  const baseCams = (base.cameras as Raw[]).map((c) => (edits[c.id] ? applyEdit(c, edits[c.id]) : c));
  return { ...base, cameras: [...baseCams, ...added.map(toCamera)] };
}

/** go2rtc stream names in a go2rtc.yaml (the keys under `streams:`). */
export function yamlStreams(yaml: string): string[] {
  const out: string[] = [];
  let inStreams = false;
  for (const line of yaml.split("\n")) {
    if (/^\S/.test(line)) inStreams = /^streams:\s*(#.*)?$/.test(line);
    else if (inStreams) {
      const m = /^ {2}([A-Za-z0-9_]+):/.exec(line);
      if (m) out.push(m[1]);
    }
  }
  return out;
}

/**
 * go2rtc config for the added cameras. Logins are systemd credentials (go2rtc.service: LoadCredential=CAM:<dir>, so
 * files <id>_user / <id>_pass become ${CAM_<id>_user} ...): go2rtc substitutes them at load and masks them in its API.
 * `logins` says which camera has which credential file.
 */
export function go2rtcYaml(added: Added[], logins: Record<string, { user: boolean; pass: boolean }>): string {
  const lines = [
    "# Written by Porchlight (apply step) from the cameras added in the app. Don't edit: it's replaced.",
    "streams:",
  ];
  for (const a of added) {
    const l = logins[a.id] ?? { user: false, pass: false };
    const auth = l.user ? `\${CAM_${a.id}_user}${l.pass ? `:\${CAM_${a.id}_pass}` : ""}@` : "";
    const s = streamsOf(a);
    for (const [name, url] of [[s.main, a.main], [s.sub, a.sub]] as const) {
      if (!name || !url) continue;
      if (!SAFE_URL.test(url)) throw new Error(`bad stream address for ${a.id}`);
      lines.push(`  ${name}:`, `    - "${url.replace(/^(rtsps?:\/\/)/, `$1${auth}`)}"`);
    }
  }
  if (lines.length === 2) lines[1] = "streams: {}";
  return lines.join("\n") + "\n";
}

/** A camera id from its name: "Garage door" → garage_door (garage_door_2 if taken). */
export function slug(name: string, taken: Set<string>): string {
  let base = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 28);
  if (!/^[a-z]/.test(base)) base = `cam_${base}`.replace(/_+$/, "");
  let id = base;
  for (let i = 2; taken.has(id) || taken.has(`${id}_sub`); i++) id = `${base}_${i}`;
  return id;
}

export interface ApplyStatus {
  revision: number;
  ok: boolean;
  error?: string;
  at: number;
  restarted?: string[];
}

/** cameras.json + the login spool, written by the app; read by apply-cli.ts as root. */
export class AddedStore {
  constructor(private dir: string) {}

  get file() {
    return path.join(this.dir, "cameras.json");
  }
  get secretsDir() {
    return path.join(this.dir, "camera-secrets");
  }

  read(): AddedFile {
    try {
      return AddedFile.parse(JSON.parse(readFileSync(this.file, "utf8")));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { revision: 0, cameras: [], edits: {} };
      throw e;
    }
  }

  status(): ApplyStatus | null {
    try {
      return JSON.parse(readFileSync(path.join(this.dir, "apply-status.json"), "utf8")) as ApplyStatus;
    } catch {
      return null;
    }
  }

  /** Login first, then cameras.json (its change is what starts apply.sh). Returns the new revision. */
  write(cameras: Added[], logins: Record<string, { user: string; password: string | null }> = {}, edits?: Record<string, BaseEdit>): number {
    mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 });
    for (const [id, l] of Object.entries(logins)) {
      const f = path.join(this.secretsDir, `${id}.json`);
      writeFileSync(`${f}.tmp`, JSON.stringify(l), { mode: 0o600 });
      chmodSync(`${f}.tmp`, 0o600);
      renameSync(`${f}.tmp`, f);
    }
    const was = this.read();
    const revision = was.revision + 1;
    const body: AddedFile = { revision, cameras, edits: edits ?? was.edits };
    writeFileSync(`${this.file}.tmp`, JSON.stringify(body, null, 1) + "\n", { mode: 0o644 });
    renameSync(`${this.file}.tmp`, this.file);
    return revision;
  }
}

export interface ProbeResult {
  ok: boolean;
  error?: string;
  video?: { codec: string; width: number; height: number; fps: number | null };
  audio?: string | null;
}

/** ffprobe a camera go2rtc doesn't know yet (12 s at most). Plain-words errors. */
export function ffprobe(url: string, timeoutS = 12): Promise<ProbeResult> {
  return new Promise((resolve) => {
    execFile(
      "ffprobe",
      ["-v", "error", "-rtsp_transport", "tcp", "-timeout", String((timeoutS - 2) * 1e6), "-show_entries",
        "stream=codec_type,codec_name,width,height,avg_frame_rate", "-of", "json", url],
      { timeout: timeoutS * 1000, maxBuffer: 1 << 20 },
      (err, stdout, stderr) => {
        const text = `${stderr ?? ""} ${err?.message ?? ""}`;
        if (err) return resolve({ ok: false, error: probeError(text, (err as { killed?: boolean }).killed) });
        try {
          const streams = (JSON.parse(stdout).streams ?? []) as Record<string, string | number>[];
          const v = streams.find((s) => s.codec_type === "video");
          if (!v) return resolve({ ok: false, error: "The camera answered but sent no video" });
          const [n, d] = String(v.avg_frame_rate ?? "0/0").split("/").map(Number);
          resolve({
            ok: true,
            video: { codec: String(v.codec_name), width: Number(v.width), height: Number(v.height), fps: d ? Math.round((n / d) * 10) / 10 : null },
            audio: (streams.find((s) => s.codec_type === "audio")?.codec_name as string | undefined) ?? null,
          });
        } catch {
          resolve({ ok: false, error: "Couldn't read the camera's answer" });
        }
      },
    );
  });
}

export function probeError(text: string, killed = false): string {
  if (/401|unauthori[sz]ed/i.test(text)) return "Wrong user name or password";
  if (/404|not found/i.test(text)) return "The camera doesn't have a stream at that path";
  if (/refused/i.test(text)) return "The camera refused the connection (wrong port?)";
  if (killed || /timed? ?out|no route|unreachable/i.test(text)) return "No answer from the camera (address, port, or firewall)";
  // ffprobe's errors often start with the URL it opened, login and all: never hand that back to the page (DEPLOY-13)
  const line = text.split("\n").map((s) => s.trim().replace(/\/\/[^/@\s]*@/g, "//***@")).find((s) => s && !/^Command failed/.test(s));
  return line ? `The camera didn't work: ${line.slice(0, 160)}` : "The camera didn't work";
}

// What the app sends (Settings → Add camera). The login is separate: password null/absent = keep the saved one.
export const CameraForm = z.object({
  name: z.string().trim().min(1).max(40),
  indoor: z.boolean(),
  note: z.string().trim().max(200).default(""),
  brand: z.string().max(20).default("other"),
  main: z.string().max(300),
  sub: z.string().max(300).nullable().default(null),
  user: z.string().max(64).default(""),
  password: z.string().max(128).nullable().optional(),
  record: Added.shape.record,
  detect: Added.shape.detect,
  describe: z.boolean().default(false),
  notify: Added.shape.notify,
  deliveries: z.boolean().default(false),
  faces: z.boolean().default(false),
  sound: z.boolean().default(false),
  sounds: Added.shape.sounds,
  probe: z.record(z.string(), z.unknown()).optional(),
});
export type CameraForm = z.infer<typeof CameraForm>;

export interface SetupOptions {
  store: AddedStore;
  /** Every camera Porchlight runs now (base + added, edits applied), and which go2rtc streams exist. */
  cameras: () => CameraConfig[];
  baseIds: Set<string>;
  go2rtcStreams: () => Promise<Record<string, { producers?: { url?: string }[] }>>;
  /** ffprobe `url` (login included) at `address`, the one its host was pinned to (tests); default: probePinned. */
  probe?: (url: string, address: string) => Promise<ProbeResult>;
  /** This machine's addresses and container networks, never a camera's (tests); default: localNet(). */
  local?: () => LocalNet;
  isAdmin: (req: Request) => boolean;
  freeBytes?: () => number | null;
  now?: () => number;
  /** Container installs: apply right away (reference install: root's path unit sees cameras.json change instead). */
  afterWrite?: () => unknown;
  /** Name lookup for rule 1's host check (tests); default: the system resolver. */
  resolve?: (host: string) => Promise<string[]>;
}

type Go2rtcStreams = Record<string, { producers?: { url?: string }[] }>;

/** Admin routes under /api/setup/cameras. */
export function cameraSetupRoutes(o: SetupOptions): Router {
  const r = Router();
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const probe = o.probe ?? ((url: string, address: string) => probePinned(url, address));
  const local = o.local ?? (() => localNet());
  // One Test at a time: each ffprobe holds threads for up to 12 s, and the app's process cap is small (2.4).
  let probing = false;
  /**
   * The first camera address that may not be dialled, with why, or null. At save this checks what a name resolves to
   * now; go2rtc resolves it again on every reconnect, so whoever controls that name's DNS can later point a saved
   * camera somewhere this never checked (only Test dials a pinned address). Saving the address instead would break
   * cameras that move with DHCP; an admin who wants it pinned types the camera's IP address.
   */
  async function refused(urls: (string | null)[]): Promise<string | null> {
    const l = local();
    for (const u of urls) {
      const h = u ? hostOf(u) : null;
      if (!h) continue;
      const p = await pinHost(h, l, o.resolve);
      if ("error" in p) return /doesn't resolve/.test(p.error) ? `${p.error}: check the name, or use the camera's IP address` : p.error;
    }
    return null;
  }
  r.use(adminOnly(o.isAdmin, "Only an admin can change cameras"));

  const view = (a: Added) => ({ ...a, streams: streamsOf(a) });

  r.get("/", (_req, res) => {
    const file = o.store.read();
    const added = new Map(file.cameras.map((a) => [a.id, a]));
    res.json({
      revision: file.revision,
      status: o.store.status(),
      freeBytes: o.freeBytes?.() ?? null,
      cameras: o.cameras().map((c) => ({ id: c.id, name: file.edits[c.id]?.name ?? c.name, indoor: file.edits[c.id]?.indoor ?? c.indoor, added: added.has(c.id), edited: !!file.edits[c.id] })),
      added: file.cameras.map(view), // includes ones still being set up
      // Config-file cameras: what their page shows (the saved edit, else the file's entry) and their fixed streams
      base: o
        .cameras()
        .filter((c) => !added.has(c.id))
        .map((c) => ({
          id: c.id,
          edited: !!file.edits[c.id],
          edit: file.edits[c.id] ?? editOf(c),
          streams: { live: c.live.full, tile: c.live.tile, record: c.record?.stream ?? null, detect: c.detect?.stream ?? null },
        })),
    });
  });

  // Config-file cameras: save the page's choices over the file's entry, or go back to the file.
  r.put("/base/:id", (req, res) => {
    const id = String(req.params.id);
    const file = o.store.read();
    if (file.cameras.some((a) => a.id === id) || !o.cameras().some((c) => c.id === id)) return res.status(404).json({ error: "Not a camera from the config file" });
    const f = BaseEdit.omit({ updated: true }).safeParse(req.body);
    if (!f.success) return res.status(400).json({ error: f.error.issues[0]?.message ?? "Bad request" });
    const e = f.data;
    if (e.record.mode === "events" && !e.detect.on) return res.status(400).json({ error: "Recording only around activity needs detection on" });
    const edit = BaseEdit.parse({ ...e, note: e.indoor ? "" : e.note, describe: !e.indoor && e.describe, updated: now() });
    const revision = o.store.write(file.cameras, {}, { ...file.edits, [id]: edit });
    void o.afterWrite?.();
    res.json({ camera: { id, edit, streams: { main: o.cameras().find((c) => c.id === id)!.live.full } }, revision });
  });

  r.delete("/base/:id", (req, res) => {
    const id = String(req.params.id);
    const file = o.store.read();
    if (!file.edits[id]) return res.status(404).json({ error: "This camera has no changes from the app" });
    const { [id]: _gone, ...rest } = file.edits;
    const revision = o.store.write(file.cameras, {}, rest);
    void o.afterWrite?.();
    res.json({ ok: true, revision });
  });

  /**
   * Hosts go2rtc already connects to (masked URLs still show the host), and those of cameras added in the app (saved,
   * maybe not applied yet), each with who uses it. `skip`: the camera being edited (its own streams may keep its host).
   */
  function usedHosts(streams: Go2rtcStreams, added: Added[], skip?: string): Map<string, string> {
    const own = skip ? new Set([skip, `${skip}_sub`]) : new Set<string>();
    const out = new Map<string, string>();
    for (const [name, s] of Object.entries(streams)) {
      if (own.has(name)) continue;
      for (const p of s.producers ?? []) {
        const h = p.url ? hostOf(p.url.replace(/\*\*\*/g, "x")) : null;
        if (h && !out.has(h)) out.set(h, `stream ${name}`);
      }
    }
    for (const a of added) {
      if (a.id === skip) continue;
      for (const u of [a.main, a.sub]) {
        const h = u ? hostOf(u) : null;
        if (h && !out.has(h)) out.set(h, a.name);
      }
    }
    return out;
  }

  /** The first of `urls` whose host is in `used`, compared after resolving names on both sides (SEC-12). */
  async function inUse(urls: (string | null)[], used: Map<string, string>): Promise<{ host: string; by: string } | null> {
    const byAddr = new Map<string, string>();
    for (const [h, by] of used) for (const a of await hostAddresses(h, o.resolve)) if (!byAddr.has(a)) byAddr.set(a, by);
    for (const u of urls) {
      const h = u ? hostOf(u) : null;
      if (!h) continue;
      for (const a of await hostAddresses(h, o.resolve)) if (byAddr.has(a)) return { host: h, by: byAddr.get(a)! };
    }
    return null;
  }
  const savedTwice = (c: { host: string; by: string }) =>
    `Porchlight already connects to ${c.host} (${c.by}). Only go2rtc may talk to a camera, and a second connection can lock a camera up until it's power-cycled, so one camera can't be added twice.`;
  const go2rtcDown = "go2rtc isn't answering, so Porchlight can't check that this camera isn't connected already. Try again in a minute.";

  r.post("/test", async (req, res) => {
    const body = z
      .object({ main: z.string().max(300), sub: z.string().max(300).nullable().default(null), user: z.string().max(64).default(""), password: z.string().max(128).default("") })
      .safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "Bad request" });
    const b = body.data;
    let urls: { main: string; sub: string | null };
    try {
      urls = { main: cleanUrl(b.main), sub: b.sub ? cleanUrl(b.sub) : null };
    } catch (e) {
      return res.status(400).json({ error: (e as Error).message });
    }
    // Each host resolved once and checked (2.4); the Test dials exactly that address, never a second DNS answer.
    const l = local();
    const pins: { url: string; address: string }[] = [];
    for (const url of [urls.main, urls.sub]) {
      if (!url) continue;
      const p = await pinHost(hostOf(url) ?? "", l, o.resolve);
      if ("error" in p) return res.status(400).json({ error: p.error });
      pins.push({ url, address: p.address });
    }
    // A camera go2rtc already reads (a saved one being edited, too) is never probed: that would be a second client.
    // The pinned addresses count too: a name that answered differently a moment ago is still the same camera.
    const streams = await o.go2rtcStreams().catch(() => null);
    if (!streams) return res.status(502).json({ error: "go2rtc isn't answering, so the test can't check the camera is free" });
    const pinnedAt = (p: { address: string }) => `rtsp://${isIP(p.address) === 6 ? `[${p.address}]` : p.address}/`;
    const busy = await inUse([urls.main, urls.sub, ...pins.map(pinnedAt)], usedHosts(streams, o.store.read().cameras));
    if (busy)
      return res.status(409).json({
        error: `Porchlight already connects to ${busy.host} (${busy.by}). Only go2rtc may talk to a camera, so it isn't tested a second time. If this is the camera you're editing, its live view shows whether it works; another camera can't use the same address.`,
      });
    if (probing) return res.status(429).json({ error: "Another camera test is running. Try again in a few seconds." });
    probing = true;
    try {
      const main = await probe(withLogin(pins[0].url, b.user, b.password), pins[0].address);
      const sub = pins[1] && main.ok ? await probe(withLogin(pins[1].url, b.user, b.password), pins[1].address) : null;
      res.json({ main, sub });
    } finally {
      probing = false;
    }
  });

  function build(f: CameraForm, id: string, prev?: Added): Added {
    const main = cleanUrl(f.main);
    const sub = f.sub ? cleanUrl(f.sub) : null;
    // Events-only keeps what the detector marked: without detection it would keep nothing.
    if (f.record.mode === "events" && !f.detect.on) throw new Error("Recording only around activity needs detection on");
    const t = now();
    return Added.parse({
      id,
      name: f.name,
      indoor: f.indoor,
      note: f.indoor ? "" : f.note,
      brand: f.brand,
      main,
      sub,
      user: f.user,
      record: { ...f.record, from: sub ? f.record.from : "main" },
      detect: f.detect,
      describe: !f.indoor && f.describe,
      notify: f.notify,
      deliveries: !f.indoor && f.describe && f.deliveries && f.record.mode !== "off",
      faces: f.faces && f.detect.on && f.record.mode !== "off",
      sound: f.sound,
      sounds: f.sounds,
      probe: f.probe ?? prev?.probe,
      created: prev?.created ?? t,
      updated: t,
    });
  }

  r.post("/", async (req, res) => {
    const f = CameraForm.safeParse(req.body);
    if (!f.success) return res.status(400).json({ error: f.error.issues[0]?.message ?? "Bad request" });
    const file = o.store.read();
    const streams = await o.go2rtcStreams().catch(() => null);
    if (!streams) return res.status(502).json({ error: go2rtcDown });
    const taken = new Set([...o.baseIds, ...file.cameras.flatMap((a) => [a.id, `${a.id}_sub`]), ...Object.keys(streams)]);
    const id = slug(f.data.name, taken);
    let a: Added;
    try {
      a = build(f.data, id);
    } catch (e) {
      return res.status(400).json({ error: e instanceof z.ZodError ? (e.issues[0]?.message ?? "Bad camera") : (e as Error).message });
    }
    const why = await refused([a.main, a.sub]);
    if (why) return res.status(400).json({ error: why });
    // Rule 1 on save too (DEPLOY-4): a host go2rtc or another camera already reads would get a second client.
    const busy = await inUse([a.main, a.sub], usedHosts(streams, file.cameras));
    if (busy) return res.status(409).json({ error: savedTwice(busy) });
    const revision = o.store.write([...file.cameras, a], { [id]: { user: f.data.user, password: f.data.password ?? "" } });
    void o.afterWrite?.();
    res.status(201).json({ camera: view(a), revision });
  });

  r.put("/:id", async (req, res) => {
    const f = CameraForm.safeParse(req.body);
    if (!f.success) return res.status(400).json({ error: f.error.issues[0]?.message ?? "Bad request" });
    const file = o.store.read();
    const prev = file.cameras.find((a) => a.id === req.params.id);
    if (!prev) return res.status(404).json({ error: "Not a camera added in the app" });
    let a: Added;
    try {
      a = build(f.data, prev.id, prev);
    } catch (e) {
      return res.status(400).json({ error: e instanceof z.ZodError ? (e.issues[0]?.message ?? "Bad camera") : (e as Error).message });
    }
    // Rule 1 (DEPLOY-4): its own streams may keep their host; anyone else's may not. With go2rtc down, only an
    // unchanged address saves (a rename shouldn't wait for go2rtc).
    const moved = a.main !== prev.main || a.sub !== prev.sub;
    const why = moved ? await refused([a.main, a.sub]) : null;
    if (why) return res.status(400).json({ error: why });
    const streams = await o.go2rtcStreams().catch(() => null);
    if (!streams && moved) return res.status(502).json({ error: go2rtcDown });
    const busy = await inUse([a.main, a.sub], usedHosts(streams ?? {}, file.cameras, prev.id));
    if (busy) return res.status(409).json({ error: savedTwice(busy) });
    // A new password, or a new user name (the saved password is kept), goes through the spool.
    const login = f.data.password != null && f.data.password !== "" ? { user: f.data.user, password: f.data.password } : f.data.user !== prev.user ? { user: f.data.user, password: null } : null;
    const revision = o.store.write(file.cameras.map((x) => (x.id === a.id ? a : x)), login ? { [a.id]: login } : {});
    void o.afterWrite?.();
    res.json({ camera: view(a), revision });
  });

  r.delete("/:id", (req, res) => {
    const file = o.store.read();
    if (!file.cameras.some((a) => a.id === req.params.id)) return res.status(404).json({ error: "Not a camera added in the app" });
    const revision = o.store.write(file.cameras.filter((a) => a.id !== req.params.id));
    void o.afterWrite?.();
    res.json({ ok: true, revision });
  });

  return r;
}
