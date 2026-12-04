import { useEffect, useState } from "react";

// Now page tiles: live video, or a snapshot refreshed every few seconds (far less data on cellular). Chosen per device
// in Settings → Now page, kept in this browser. Auto = live on Wi-Fi or at home, snapshots on cellular. iPhone Safari
// can't tell Wi-Fi from cellular (no navigator.connection), so there the server says whether the phone is at home
// (/api/where: LAN or the house's own public address) and anywhere else counts as cellular.

export type TileMode = "auto" | "live" | "snapshots";
export const SNAPSHOT_EVERY = [3, 5, 10] as const;
export type SnapshotEvery = (typeof SNAPSHOT_EVERY)[number];
export interface TilePrefs {
  mode: TileMode;
  every: SnapshotEvery;
}

const KEY = "porchlight.tiles";
const DEFAULTS: TilePrefs = { mode: "auto", every: 5 };
const listeners = new Set<() => void>();

export function readTilePrefs(): TilePrefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<TilePrefs>;
    return {
      mode: v.mode === "live" || v.mode === "snapshots" || v.mode === "auto" ? v.mode : DEFAULTS.mode,
      every: SNAPSHOT_EVERY.includes(v.every as SnapshotEvery) ? (v.every as SnapshotEvery) : DEFAULTS.every,
    };
  } catch {
    return DEFAULTS; // private mode
  }
}

export function setTilePrefs(change: Partial<TilePrefs>) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...readTilePrefs(), ...change }));
  } catch {
    // private mode: nothing kept
  }
  listeners.forEach((l) => l());
}

export function useTilePrefs(): TilePrefs {
  const [prefs, setPrefs] = useState(readTilePrefs);
  useEffect(() => {
    const l = () => setPrefs(readTilePrefs());
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return prefs;
}

/** What the browser says about its network, where it says anything (Chrome on Android; not Safari). */
export interface NetInfo {
  type?: string;
  saveData?: boolean;
}

/** Live or snapshots for this mode; null = not known yet (waiting for the home check). */
export function tileKind(mode: TileMode, net: NetInfo | undefined, home: boolean | null): "live" | "snapshots" | null {
  if (mode !== "auto") return mode;
  if (net?.saveData || net?.type === "cellular") return "snapshots";
  if (net?.type === "wifi" || net?.type === "ethernet") return "live";
  if (home === null) return null;
  return home ? "live" : "snapshots";
}

const connection = () => (navigator as Navigator & { connection?: NetInfo & EventTarget }).connection;

/** The tile kind for this device right now. Auto asks the server again on every return to the app and network change. */
export function useTileKind(prefs: TilePrefs): "live" | "snapshots" | null {
  const [home, setHome] = useState<boolean | null>(null);
  const [net, setNet] = useState<NetInfo | undefined>(() => connection() && { type: connection()!.type, saveData: connection()!.saveData });
  const needHome = prefs.mode === "auto" && tileKind("auto", net, null) === null;

  useEffect(() => {
    const c = connection();
    if (!c) return;
    const onChange = () => setNet({ type: c.type, saveData: c.saveData });
    c.addEventListener("change", onChange);
    return () => c.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (!needHome) return;
    let cancelled = false;
    const check = () =>
      fetch("/api/where", { cache: "no-store", credentials: "same-origin" })
        .then((r) => (r.ok ? (r.json() as Promise<{ home: boolean }>) : Promise.reject(new Error(String(r.status)))))
        .then((r) => !cancelled && setHome(r.home === true))
        .catch(() => !cancelled && setHome((h) => h ?? false)); // unknown = away: snapshots cost least
    check();
    const onVisible = () => document.visibilityState === "visible" && check();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", check);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", check);
    };
  }, [needHome]);

  return tileKind(prefs.mode, net, home);
}

/** Cameras in this person's order: the ones they placed first, then any others (new cameras) in the install's order. */
export function orderTiles<T extends { id: string }>(cameras: T[], order: string[]): T[] {
  const rank = new Map(order.map((id, i) => [id, i]));
  return cameras
    .map((c, i) => ({ c, r: rank.get(c.id) ?? order.length + i }))
    .sort((a, b) => a.r - b.r)
    .map((x) => x.c);
}

/** The list with the item at `from` moved to `to`. */
export function moveTo<T>(list: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return list;
  const next = list.slice();
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}
