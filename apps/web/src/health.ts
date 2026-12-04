import { http } from "./http";

// Camera health (apps/server/src/health.ts; shape in docs/features-2026-12.md): one row per camera this person sees.

export type HealthState = "ok" | "offline" | "covered" | "dark" | "blurry" | "moved" | "lost" | "unknown";
export interface CameraHealth {
  id: string;
  name: string;
  state: HealthState;
  since: number;
  detail: string;
  checks: {
    stream: "ok" | "partial" | "down" | "unknown";
    recording: "ok" | "stale" | "off" | "events-only";
    aim: "ok" | "moved" | "covered" | "dark" | "lost" | "learning" | "off" | "unknown";
    sharp: "ok" | "blurry" | "unknown";
  };
  newestSegmentAge: number | null;
}

export const cameraHealth = {
  list: () => http<{ checked: number; cameras: CameraHealth[] }>("/api/camera-health"),
};

export const HEALTH_LABEL: Record<HealthState, string> = {
  ok: "Fine", offline: "Offline", covered: "Covered", dark: "Dark", blurry: "Blurry", moved: "Moved", lost: "Can't find its view", unknown: "Not sure",
};

/** States worth a person's attention (dark is lights off, unknown is nothing to go on: neither is a fault). */
export const needsLook = (s: HealthState) => s === "offline" || s === "covered" || s === "blurry" || s === "moved" || s === "lost";
