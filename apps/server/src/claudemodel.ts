import Anthropic from "@anthropic-ai/sdk";
import type { CameraConfig } from "./config.js";
import { metrics } from "./metrics.js";

// Which Claude model checks a camera's pictures (the verifier, the delivery judge, alerts in your words):
// `claude.cameras[<camera id>]`, else the top-level `claude.model`. Ask is text only and has its own `ask.model`.
// The override lives in the top-level claude block, not in the camera object: the detector, sound, heard and aim
// services fingerprint camera objects, so a model change there would restart them for nothing.
// The reference install (2026-12-07, after an offline Haiku vs Sonnet comparison): Sonnet by default, one camera on Haiku.

/** The part of the config that picks models: the default and the per-camera overrides. */
export type ClaudeModels = { model: string; cameras?: Record<string, string> };

/** One client for every camera, or one per camera (made by `perCamera`). */
export type ByCamera<T> = T | ((cam: CameraConfig) => T);

export const forCamera = <T extends object>(v: ByCamera<T>, cam: CameraConfig): T =>
  typeof v === "function" ? (v as (cam: CameraConfig) => T)(cam) : v;

export const claudeModelOf = (cam: Pick<CameraConfig, "id">, c: ClaudeModels): string =>
  (c.cameras && Object.hasOwn(c.cameras, cam.id) ? c.cameras[cam.id] : undefined) ?? c.model;

/** A client per model, made once and shared by the cameras that use that model. */
export function perCamera<T>(models: ClaudeModels, make: (model: string) => T): (cam: CameraConfig) => T {
  const made = new Map<string, T>();
  return (cam) => {
    const model = claudeModelOf(cam, models);
    let c = made.get(model);
    if (!c) made.set(model, (c = make(model)));
    return c;
  };
}

/** "yard_cam claude-haiku-5-5, porch_cam claude-sonnet-5-5" for the start-up log. */
export const modelsLine = (cams: CameraConfig[], c: ClaudeModels) => cams.map((x) => `${x.id} ${claudeModelOf(x, c)}`).join(", ");

/** claude.cameras entries naming no camera (a typo, or a camera since removed): said at start, never fatal. */
export const strayOverrides = (cams: Pick<CameraConfig, "id">[], c: ClaudeModels): string[] =>
  Object.keys(c.cameras ?? {}).filter((id) => !cams.some((x) => x.id === id));

/**
 * Ask Anthropic whether each model name exists. A mistyped camera or top-level model fails every check on its cameras
 * (not found is not retried), so nothing there would push: say so loudly and set porchlight_claude_model_unknown{model}
 * = 1 (PorchlightClaudeModelUnknown). A lookup that fails for another reason (offline, rate limit, overloaded) says
 * nothing about the name: the gauge is left alone and that name is returned in `failed` for a later try.
 */
export async function checkModels(
  models: Iterable<string>,
  retrieve: (model: string) => Promise<unknown>,
  log: (msg: string) => void = (m) => console.error(`[claude] ${m}`),
): Promise<{ unknown: string[]; failed: string[] }> {
  const unknown: string[] = [];
  const failed: string[] = [];
  for (const model of new Set(models)) {
    try {
      await retrieve(model);
      metrics.claudeModelUnknown.set({ model }, 0);
    } catch (e) {
      if (e instanceof Anthropic.NotFoundError) {
        unknown.push(model);
        metrics.claudeModelUnknown.set({ model }, 1);
        log(`UNKNOWN MODEL "${model}": Anthropic has no such model, so every check that uses it fails and nothing it gates is pushed. Fix claude.model (or claude.cameras) in the config.`);
      } else {
        failed.push(model);
        log(`couldn't check model "${model}" (tried again later): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  return { unknown, failed };
}

/** Wait `ms` on a relative timer that never holds the process open (rule 3: nothing re-arms at a wall-clock instant). */
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());

/**
 * checkModels until every name has a real answer (found or not found): a start while Anthropic or the network is down
 * would otherwise never check the names at all. Retries back off from `firstMs` (1 min) to `maxMs` (30 min) and keep
 * going; `stopped()` ends them (app shutdown, tests).
 */
export async function checkModelsUntilAnswered(
  models: Iterable<string>,
  retrieve: (model: string) => Promise<unknown>,
  o: { log?: (msg: string) => void; sleep?: (ms: number) => Promise<void>; firstMs?: number; maxMs?: number; stopped?: () => boolean } = {},
): Promise<string[]> {
  const sleep = o.sleep ?? pause;
  const max = o.maxMs ?? 30 * 60_000;
  let wait = o.firstMs ?? 60_000;
  let left = [...new Set(models)];
  const unknown: string[] = [];
  for (;;) {
    const r = await checkModels(left, retrieve, o.log);
    unknown.push(...r.unknown);
    left = r.failed;
    if (!left.length || o.stopped?.()) return unknown;
    await sleep(wait);
    if (o.stopped?.()) return unknown;
    wait = Math.min(wait * 2, max);
  }
}

/** Every model the config uses for checks: each Claude camera's picture model and Ask's. */
export const modelsInUse = (cams: CameraConfig[], c: ClaudeModels, ask?: string) => [
  ...cams.map((x) => claudeModelOf(x, c)),
  ...(ask ? [ask] : []),
];
