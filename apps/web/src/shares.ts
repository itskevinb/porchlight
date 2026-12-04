import { useEffect, useState } from "react";
import { http } from "./http";
import { clock } from "./format";
import { registerReset } from "./reset";

// Shared links (apps/server/src/shares.ts, admins): a link to one moment's clip or snapshot that works without an
// account until it expires or is revoked. Off unless the install turns it on (GET /api/features → shares).

export type ShareKind = "clip" | "snapshot";
export const SHARE_HOURS = [1, 6, 24, 72, 168] as const;
export type ShareHours = (typeof SHARE_HOURS)[number];

export interface Share {
  id: string;
  momentId: string;
  camera: string;
  kind: ShareKind;
  title: string;
  created: number;
  expires: number;
  createdBy: { id: string; name: string };
  revoked: number | null;
  views: number;
  lastViewed: number | null;
}

export const shares = {
  list: () => http<{ shares: Share[] }>("/api/shares").then((r) => r.shares),
  create: (momentId: string, kind: ShareKind, hours: ShareHours) => http<{ share: Share; url: string }>("/api/shares", { method: "POST", body: { momentId, kind, hours } }),
  revoke: (id: string) => http<{ ok: true }>(`/api/shares/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

export const hoursLabel = (h: number) => (h < 24 ? `${h} h` : h === 168 ? "1 week" : `${h / 24} day${h === 24 ? "" : "s"}`);

export function shareState(s: Pick<Share, "revoked" | "expires">, now = Date.now() / 1000): "active" | "expired" | "revoked" {
  if (s.revoked !== null) return "revoked";
  return s.expires > now ? "active" : "expired";
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "today 14:30", "tomorrow 09:00", "yesterday 18:00", "Fri 4 Dec 10:15": expiry is mostly in the future. */
export function when(t: number, now = new Date()): string {
  const d = new Date(t * 1000);
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / 86_400_000);
  const day = days === 0 ? "today" : days === 1 ? "tomorrow" : days === -1 ? "yesterday" : `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return `${day} ${clock(t)}`;
}

/** "Works until tomorrow 14:30", "Expired yesterday 09:00", "Turned off Fri 4 Dec 10:15". */
export function shareNote(s: Pick<Share, "revoked" | "expires">, now = new Date()): string {
  const at = (t: number) => when(t, now);
  const st = shareState(s, now.getTime() / 1000);
  if (st === "revoked") return `Turned off ${at(s.revoked!)}`;
  return st === "active" ? `Works until ${at(s.expires)}` : `Expired ${at(s.expires)}`;
}

let featureAsk: Promise<boolean> | null = null;
registerReset(() => (featureAsk = null));
/** Is sharing turned on for this install (asked once per page load). */
export function useSharesOn(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    featureAsk ??= fetch("/api/features")
      .then((r) => (r.ok ? r.json() : {}))
      .then((f: { shares?: boolean }) => !!f.shares)
      .catch(() => {
        featureAsk = null;
        return false;
      });
    let live = true;
    void featureAsk.then((v) => live && setOn(v));
    return () => {
      live = false;
    };
  }, []);
  return on;
}
