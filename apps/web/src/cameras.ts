import { http } from "./http";
// Settings → Cameras: the admin API (apps/server/src/camerasetup.ts) and the brand presets for stream addresses.

export type RecordMode = "continuous" | "events" | "off";
export type Label = "person" | "car" | "dog" | "cat" | "animal";

export interface StreamInfo {
  codec: string;
  width: number;
  height: number;
  fps: number | null;
}
export interface ProbeResult {
  ok: boolean;
  error?: string;
  video?: StreamInfo;
  audio?: string | null;
}

/** Sounds a camera's microphone can listen for besides smoke / CO (server: config.ts HEARD_SOUNDS). */
export const HEARD = ["glass_break", "dog_bark"] as const;
export type Heard = (typeof HEARD)[number];
export type NotifyLabel = "person" | "car" | "package" | Heard;

export interface AddedCamera {
  id: string;
  name: string;
  indoor: boolean;
  note: string;
  brand: string;
  main: string; // rtsp://host:port/path, no login
  sub: string | null;
  user: string;
  record: { mode: RecordMode; days: number; from: "main" | "sub" };
  detect: { on: boolean; labels: Label[] };
  describe: boolean;
  notify: NotifyLabel[];
  deliveries: boolean; // package check (outdoor, Claude on, recording on)
  faces: boolean; // face recognition (detection + recording on; runs in the house)
  sound?: boolean; // smoke / CO alarms from the camera's microphone (runs in the house)
  sounds?: Heard[]; // glass breaking, dog barking from the microphone (YAMNet, runs in the house)
  probe?: { main?: StreamInfo; sub?: StreamInfo };
  streams: { main: string; sub: string | null };
}

/** The page's choices for a camera from the config file (its streams and logins stay in the file). */
export interface BaseEdit {
  name: string;
  indoor: boolean;
  note: string;
  record: { mode: RecordMode; days: number };
  detect: { on: boolean; labels: Label[] };
  describe: boolean;
  notify: NotifyLabel[];
  deliveries: boolean;
  faces: boolean;
  sound: boolean;
  sounds: Heard[];
}

export interface BaseCamera {
  id: string;
  edited: boolean; // changed in the app (else exactly as the config file has it)
  edit: BaseEdit;
  streams: { live: string; tile: string; record: string | null; detect: string | null };
}

export interface ApplyStatus {
  revision: number;
  ok: boolean;
  error?: string;
  at: number;
  restarted?: string[];
}

export interface SetupList {
  revision: number;
  status: ApplyStatus | null;
  freeBytes: number | null;
  cameras: { id: string; name: string; indoor: boolean; added: boolean; edited?: boolean }[];
  added: AddedCamera[];
  base: BaseCamera[];
}

export type CameraForm = Omit<AddedCamera, "id" | "streams"> & { password?: string | null };

const call = <T,>(url: string, method = "GET", body?: unknown) => http<T>(url, { method, body: body || undefined });

const BASE = "/api/setup/cameras";
export const setup = {
  list: () => call<SetupList>(`${BASE}/`),
  test: (b: { main: string; sub: string | null; user: string; password: string }) => call<{ main: ProbeResult; sub: ProbeResult | null }>(`${BASE}/test`, "POST", b),
  add: (f: CameraForm) => call<{ camera: AddedCamera; revision: number }>(`${BASE}/`, "POST", f),
  update: (id: string, f: CameraForm) => call<{ camera: AddedCamera; revision: number }>(`${BASE}/${encodeURIComponent(id)}`, "PUT", f),
  remove: (id: string) => call<{ revision: number }>(`${BASE}/${encodeURIComponent(id)}`, "DELETE"),
  updateBase: (id: string, e: BaseEdit) => call<{ revision: number }>(`${BASE}/base/${encodeURIComponent(id)}`, "PUT", e),
  resetBase: (id: string) => call<{ revision: number }>(`${BASE}/base/${encodeURIComponent(id)}`, "DELETE"),
};

// Stream paths by brand (port 554). "other" = paste the addresses.
export interface Preset {
  id: string;
  name: string;
  main?: string;
  sub?: string;
  hint?: string;
}
export const PRESETS: Preset[] = [
  { id: "dahua", name: "Dahua, Amcrest, Lorex", main: "/cam/realmonitor?channel=1&subtype=0", sub: "/cam/realmonitor?channel=1&subtype=1" },
  { id: "hikvision", name: "Hikvision, Annke", main: "/Streaming/Channels/101", sub: "/Streaming/Channels/102" },
  { id: "reolink", name: "Reolink", main: "/h264Preview_01_main", sub: "/h264Preview_01_sub", hint: "Turn on RTSP in the camera's network settings. H.265-only models use h265Preview_01_main: pick Other and paste it." },
  { id: "tapo", name: "TP-Link Tapo", main: "/stream1", sub: "/stream2", hint: "Use the camera account set in the Tapo app (Advanced settings), not your TP-Link login." },
  { id: "axis", name: "Axis", main: "/axis-media/media.amp", sub: "/axis-media/media.amp?resolution=640x360" },
  { id: "unifi", name: "UniFi Protect", hint: "In Protect, turn on RTSP for the camera and paste the rtsps:// addresses it shows (High, and Low for the sub stream). No user name or password." },
  { id: "other", name: "Other (paste the address)" },
];
export const preset = (id: string) => PRESETS.find((p) => p.id === id) ?? PRESETS[PRESETS.length - 1];

export function presetUrls(p: Preset, host: string): { main: string; sub: string | null } | null {
  const h = host.trim();
  if (!p.main || !h) return null;
  const hp = /:\d+$/.test(h) || /^\[.*\]:\d+$/.test(h) ? h : `${h}:554`;
  return { main: `rtsp://${hp}${p.main}`, sub: p.sub ? `rtsp://${hp}${p.sub}` : null };
}

/** For editing: the host when the saved addresses are exactly the preset's, else null (shown as "other"). */
export function presetHost(p: Preset, main: string, sub: string | null): string | null {
  if (!p.main) return null;
  const m = /^rtsp:\/\/([^/]+?)(?::554)?(\/.*)$/.exec(main);
  if (!m) return null;
  const urls = presetUrls(p, m[1]);
  return urls && urls.main === main && urls.sub === sub ? m[1] : null;
}

/** A pasted address with a login in it: split the login out (it goes in the user and password fields). */
export function splitLogin(raw: string): { url: string; user?: string; password?: string } {
  const m = /^(rtsps?:\/\/)([^@/]*)@(.*)$/i.exec(raw.trim());
  if (!m) return { url: raw.trim() };
  const [user, ...rest] = m[2].split(":");
  const dec = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  return { url: m[1] + m[3], user: dec(user), password: rest.length ? dec(rest.join(":")) : undefined };
}

/**
 * A camera added in the app: its phone alerts. "package" (a delivery check's push, notifier.ts onDelivery) isn't a
 * checkbox: it follows the Package check switch, like a config-file camera's (WEB-9: added cameras never had it).
 */
export function addedNotify(detect: boolean, notify: ("person" | "car")[], deliveries: boolean, heard: Heard[] = []): AddedCamera["notify"] {
  const seen: NotifyLabel[] = !detect ? [] : deliveries ? [...notify, "package"] : notify;
  return [...seen, ...heard];
}

const CODEC: Record<string, string> = { h264: "H.264", hevc: "H.265", h265: "H.265", mjpeg: "MJPEG" };
export const describeStream = (s: StreamInfo) =>
  [CODEC[s.codec] ?? s.codec.toUpperCase(), `${s.width}×${s.height}`, s.fps ? `${Math.round(s.fps)} fps` : null].filter(Boolean).join(" · ");

/** Things worth saying about what Test found. */
export function streamWarnings(main?: StreamInfo, sub?: StreamInfo | null): string[] {
  const out: string[] = [];
  if (main && (main.codec === "hevc" || main.codec === "h265"))
    out.push("The main stream is H.265: recording works, but live view needs H.264 on most browsers. Switch the camera to H.264 if you can.");
  if (main && !sub && main.width > 1920)
    out.push("No sub stream: the detector would decode the full picture, which is heavy for a small server's CPU. Add the sub stream if the camera has one.");
  return out;
}

export function gb(bytes: number): string {
  return bytes >= 1e12 ? `${(bytes / 1e12).toFixed(1)} TB` : `${Math.round(bytes / 1e9)} GB`;
}
