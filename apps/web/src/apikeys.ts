import { useEffect, useState } from "react";
import { http } from "./http";
import { registerReset } from "./reset";

// Settings → API and Home Assistant (admins; apps/server/src/apikeys.ts, homeassistant.ts): API keys for /api/v1 and
// the Home Assistant link's state. A key is shown once, when it is made; only its hash is kept.

export interface ApiKey {
  id: string;
  name: string;
  hint: string;
  scopes: string[];
  cameras: string[] | null;
  remote: boolean;
  created: number;
  createdBy: { id: string; name: string };
  expires: number | null;
  revoked: number | null;
  lastUsed: number | null;
  lastFrom: string | null;
}

export interface HaStatus {
  mode: "on" | "removing" | "removed" | "off";
  why?: string;
  broker?: string;
  connected?: boolean;
  lastError?: string | null;
  entities?: number;
  cameras?: string[];
  lastPublish?: number | null;
  entityIds?: string[];
}

export interface ApiSettings {
  phone?: { lastCheckIn: number | null; reporting: boolean; id: string | null; hours: number; devices: { id: string; name: string; created: number }[] };
  keys: ApiKey[];
  scopes: { id: string; name: string }[];
  cameras: { id: string; name: string }[];
  expiryDays: number[];
  status: { api: boolean; homeAssistant: HaStatus | null };
}

export const apiKeys = {
  get: () => http<ApiSettings>("/api/setup/api-keys"),
  phone: (id: string | null, hours: number) => http("/api/setup/api-keys/phone", { method: "POST", body: { id, hours } }),
  create: (body: { name: string; scopes: string[]; cameras: string[] | null; remote: boolean; expiresDays: number | null }) =>
    http<{ key: ApiKey; token: string }>("/api/setup/api-keys", { method: "POST", body }),
  revoke: (id: string) => http<{ ok: true }>(`/api/setup/api-keys/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

export function keyState(k: Pick<ApiKey, "revoked" | "expires">, now = Date.now() / 1000): "working" | "revoked" | "expired" {
  if (k.revoked !== null) return "revoked";
  return k.expires !== null && k.expires <= now ? "expired" : "working";
}

/** "Connected to 10.0.0.42:1883 · 18 entities", "Not connected: bad user name or password", "Off: no MQTT_PASSWORD credential". */
export function haLine(s: HaStatus | null): string {
  if (!s) return "Not set up on this install (mqtt in the config)";
  if (s.mode === "off") return `Off: ${s.why ?? "not started"}`;
  if (s.mode === "removed" || s.mode === "removing") return "Turned off: its entities were removed from Home Assistant";
  if (s.connected) return `Connected to ${s.broker} · ${s.entities} ${s.entities === 1 ? "entity" : "entities"}`;
  return `Not connected to ${s.broker}${s.lastError ? `: ${s.lastError}` : ""}`;
}

let ask: Promise<boolean> | null = null;
registerReset(() => (ask = null));
/** Is the API or the Home Assistant link set up on this install (GET /api/features), asked once per page load. */
export function useIntegrationsOn(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    ask ??= fetch("/api/features")
      .then((r) => (r.ok ? r.json() : {}))
      .then((f: { api?: boolean; homeAssistant?: boolean }) => !!f.api || !!f.homeAssistant)
      .catch(() => {
        ask = null;
        return false;
      });
    let live = true;
    void ask.then((v) => live && setOn(v));
    return () => {
      live = false;
    };
  }, []);
  return on;
}
