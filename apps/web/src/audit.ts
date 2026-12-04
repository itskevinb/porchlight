// Audit log display helpers (pages/Audit.tsx): the server's event shape (apps/server/src/audit.ts), its kinds in
// words, and times in the house's time zone. Pure, so they are tested without a browser.

export type AuditKind =
  | "signin" | "signin_failed" | "signout" | "watch_live" | "watch_recording" | "watch_clip" | "settings" | "zones"
  | "share_created" | "share_revoked" | "share_viewed" | "api";

export interface AuditEvent {
  at: number;
  kind: AuditKind;
  user: { id: string; name: string } | null;
  ip: string | null;
  camera?: string;
  momentId?: string;
  shareId?: string;
  detail?: string;
}

/** The kind filter: groups of kinds, sent as ?kind=a,b. */
export const KIND_FILTERS: { id: string; label: string; kinds: AuditKind[] }[] = [
  { id: "all", label: "Everything", kinds: [] },
  { id: "signin", label: "Sign-ins", kinds: ["signin", "signin_failed", "signout"] },
  { id: "failed", label: "Failed sign-ins", kinds: ["signin_failed"] },
  { id: "watch", label: "Watching", kinds: ["watch_live", "watch_recording", "watch_clip"] },
  { id: "changes", label: "Changes", kinds: ["settings", "zones"] },
  { id: "shares", label: "Share links", kinds: ["share_created", "share_revoked", "share_viewed"] },
  { id: "api", label: "API keys", kinds: ["api"] },
];

/** What part of the app a settings route changed, in words. */
const AREAS: [RegExp, string][] = [
  [/^\/api\/moments\/[^/]+\/(incorrect|correct)$/, "a moment's verdict"],
  [/^\/api\/moments\/delete$/, "moments (deleted)"],
  [/^\/api\/auth\/me$/, "their display settings"],
  [/^\/api\/auth\/passkey/, "their passkeys"],
  [/^\/api\/auth\/passkeys/, "their passkeys"],
  [/^\/api\/auth\/users/, "people"],
  [/^\/api\/auth\/first-run$/, "the first admin"],
  [/^\/api\/setup\/cameras/, "cameras"],
  [/^\/api\/setup\/site/, "this install"],
  [/^\/api\/push/, "notifications"],
  [/^\/api\/watches/, "alerts in their words"],
  [/^\/api\/homekit/, "Apple Home"],
  [/^\/api\/aim/, "camera aim"],
  [/^\/api\/ignore-suggestions/, "ignore suggestions"],
  [/^\/api\/faces/, "faces"],
  [/^\/api\/shares/, "share links"],
  [/^\/api\/setup\/api-keys/, "API keys"],
];

export function areaOf(detail: string | undefined): string {
  const p = (detail ?? "").split(" ")[1] ?? "";
  return AREAS.find(([re]) => re.test(p))?.[1] ?? "a setting";
}

/** One line for an event: what happened, in words. `name` turns a camera id into its name. */
export function describe(e: AuditEvent, name: (camera: string) => string): string {
  const cam = e.camera ? name(e.camera) : "a camera";
  switch (e.kind) {
    case "signin":
      return "Signed in";
    case "signin_failed":
      return "Sign-in failed";
    case "signout":
      return "Signed out";
    case "watch_live":
      return e.detail === "snapshots" ? `Saw ${cam}'s snapshots` : `Watched ${cam} live`;
    case "watch_recording":
      return `Played ${cam}'s recording`;
    case "watch_clip":
      return `Played a clip from ${cam}`;
    case "zones":
      return `Changed ${cam}'s zones`;
    case "settings":
      return `Changed ${areaOf(e.detail)}`;
    case "share_created":
      return `Shared a clip from ${cam}`;
    case "share_revoked":
      return "Stopped a share link";
    case "share_viewed":
      return "A share link was opened";
    case "api":
      return `Used the API (${(e.detail ?? "").replace(/^GET \/api\/v1/, "") || "/"})`;
  }
}

/** "14:05" / "2:05 PM" and "Thu 27 Nov" in the house's time zone (the browser's when it isn't known). */
export function houseTime(t: number, timeZone: string | undefined, twelve: boolean) {
  const d = new Date(t * 1000);
  const tz = timeZone ? { timeZone } : {};
  let time: string;
  let day: string;
  try {
    time = new Intl.DateTimeFormat("en-GB", { ...tz, hour: twelve ? "numeric" : "2-digit", minute: "2-digit", hour12: twelve }).format(d).replace(/\bam\b/, "AM").replace(/\bpm\b/, "PM");
    day = new Intl.DateTimeFormat("en-GB", { ...tz, weekday: "short", day: "numeric", month: "short" }).format(d).replace(",", "");
  } catch {
    return houseTime(t, undefined, twelve); // a zone this browser doesn't know
  }
  return { time, day };
}
