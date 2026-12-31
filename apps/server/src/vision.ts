import { cameraPrompt, evidenceRule } from "./camera-prompt.js";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod/v4";
import { metrics } from "./metrics.js";
import { timedFetch, type Stages } from "./visiontiming.js";
import Anthropic from "@anthropic-ai/sdk";

export const SOL = "gpt-6.2-sol";
const SOL_MS = 2000; // 32/35 matched shadow checks finished within 2 s. Never send a speculative second request.
const CLAUDE_MS = 60_000; // Claude alone or after Sol-first, including one quick retry.
const RECOVERY_MS = 20_000; // Only after the configured backup failed on this check.
type Task = "verification" | "match" | "delivery" | "reminder";
// undefined = Claude only, null = Sol configured but unavailable.
// A bare key retains the original Sol-first route. Never infer consent from a credential.
export type SolKey = string | { fallback: string } | null | undefined;

export function solRoute(mode: "claude" | "claude-with-sol" | "sol", read: () => string | null): SolKey {
  if (mode === "claude") return undefined;
  const key = read();
  if (!key) return null;
  return mode === "sol" ? key : { fallback: key };
}

class VisionFailure extends Error {
  constructor(readonly transient: boolean, readonly reason = "invalid", readonly retrySeconds = 0) {
    super("Camera vision unavailable");
  }
}

export function isTransient(err: unknown): boolean {
  return (err instanceof VisionFailure && err.transient) ||
    err instanceof Anthropic.RateLimitError ||
    err instanceof Anthropic.InternalServerError ||
    err instanceof Anthropic.APIConnectionError ||
    (err instanceof Anthropic.APIError && (err.status === 529 || err.status === 408));
}

// Persist the delay on the affected record. Keep long cooldowns out of the serial verifier queue.
export function retryAt(err: unknown, attempts: number, now: number) {
  if (!(err instanceof VisionFailure) || !err.transient) return undefined;
  return now + Math.max(attempts === 1 ? 10 : 30, err.retrySeconds);
}

const lastWarning = new Map<string, number>();
function failure(err: unknown, timeout: boolean) {
  if (timeout) return new VisionFailure(true, "timeout");
  if (err instanceof VisionFailure) return err;
  if (err instanceof Anthropic.APIError && err.status) {
    const after = err.headers?.get("retry-after");
    const ms = Number(err.headers?.get("retry-after-ms"));
    const seconds = after ? (/^\d+(?:\.\d+)?$/.test(after) ? Number(after) : (Date.parse(after) - Date.now()) / 1000) : 0;
    return new VisionFailure(isTransient(err), "http_" + err.status, Math.min(60, Math.ceil(ms > 0 ? ms / 1000 : seconds) || 0));
  }
  return new VisionFailure(isTransient(err), err instanceof z.ZodError || err instanceof SyntaxError ? "invalid" : "transport");
}

// Bound the entire attempt, including body reads. A late answer cannot reach a notification hook.
async function attempt<T>(task: Task, provider: "sol" | "claude", ms: number, run: (signal: AbortSignal, stages: Stages, elapsed: () => number) => Promise<T>) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const stages: Stages = {};
  let result = "ok";
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new VisionFailure(true));
    }, ms);
  });
  try {
    const answer = await Promise.race([run(controller.signal, stages, elapsed), deadline]);
    metrics.visionAttempts.inc({ task, provider, result: "ok" });
    return answer;
  } catch (err) {
    const timeout = controller.signal.aborted;
    metrics.visionAttempts.inc({ task, provider, result: timeout ? "timeout" : "failed" });
    // SDK, validation and transport errors can contain headers, images or prompt text.
    const safe = failure(err, timeout);
    result = safe.reason;
    const code = provider + " " + safe.reason;
    if (Date.now() - (lastWarning.get(code) ?? -Infinity) >= 60_000) {
      lastWarning.set(code, Date.now());
      console.warn(`[vision] ${code} (${task})`);
    }
    throw safe;
  } finally {
    clearTimeout(timer!);
    console.info("[vision-timing]", JSON.stringify({ task, provider, result, limit: ms, ...stages, total: elapsed() }));
  }
}

const refusal = z.object({ type: z.literal("refusal") });
const envelope = z.object({
  model: z.string().refine((id) => id === SOL || id.startsWith(`${SOL}-`)),
  status: z.literal("completed"),
  output: z.array(z.discriminatedUnion("type", [
    z.object({ type: z.literal("reasoning") }),
    z.object({
      type: z.literal("message"), role: z.literal("assistant"), status: z.literal("completed"),
      content: z.tuple([z.union([refusal, z.object({ type: z.literal("output_text"), text: z.string() })])]),
    }),
  ])),
});

export function cameraVision(apiKey: string, model: string, solKey: SolKey, thinking: "adaptive" | "disabled" = "adaptive") {
  const client = new Anthropic({ apiKey, maxRetries: 0, timeout: CLAUDE_MS, logLevel: "off" });
  let timeouts = 0, skipUntil = 0, claudeProbeAt = 0;
  return async function check<S extends z.ZodObject<{ description: z.ZodString }>>(
    task: Task, schema: S, images: [Buffer, Buffer], text: string, idleSince?: number,
  ) {
    function validate(value: unknown) {
      const answer = schema.strict().parse(value) as z.output<S>;
      if (!answer.description.trim()) throw new VisionFailure(false);
      return answer;
    }
    const packageCheck = task === "delivery" || task === "reminder";
    const verification = task === "verification";
    const backup = solKey && typeof solKey === "object" ? solKey.fallback : undefined;
    // Preserve Claude's full presence window. Bound the serial queue only with a configured backup.
    const claudeLimit = !backup ? CLAUDE_MS : verification ? 5000 : packageCheck ? 15_000 : 10_000;
    const askSol = async (key: string) => {
      // Spend only time saved by polling an idle verifier sooner. Keep 2.25 s
      // for Claude out of the five seconds, and never extend a recovery probe.
      const saved = typeof solKey !== "string" || idleSince === undefined || timeouts ? 0 :
        Math.max(0, Math.min(250, Math.floor(750 - (performance.now() - idleSince))));
      const limit = packageCheck ? 15_000 : backup ? 8000 : verification ? SOL_MS + saved : 3500;
      return attempt(task, "sol", limit, async (signal, stages, elapsed) => {
        const { $schema, ...json } = schema.toJSONSchema();
        const body = JSON.stringify({
          instructions: evidenceRule, model: SOL, store: false, service_tier: "default", reasoning: { effort: "low" }, max_output_tokens: 512,
          input: [{ role: "user", content: [
            ...images.map((b) => ({ type: "input_image", detail: "high", image_url: `data:image/jpeg;base64,${b.toString("base64")}` })),
            { type: "input_text", text },
          ] }],
          text: { format: { type: "json_schema", name: task, strict: true, schema: json } },
        });
        stages.bytes = Buffer.byteLength(body);
        stages.prepared = elapsed();
        const response = await timedFetch("https://api.openai.com/v1/responses", {
          method: "POST", redirect: "error", signal,
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body,
        }, stages, elapsed);
        stages.headers = elapsed();
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new VisionFailure(false, "http_" + response.status);
        }
        const raw = await response.json();
        stages.decoded = elapsed();
        if (raw.status === "incomplete") throw new VisionFailure(false, "incomplete");
        const messages = envelope.parse(raw).output.filter((item) => item.type === "message");
        if (messages.length !== 1) throw new VisionFailure(false);
        const content = messages[0].content[0];
        if (content.type === "refusal") throw new VisionFailure(false, "refusal");
        const verdict = validate(JSON.parse(content.text));
        stages.validated = elapsed();
        return { ...verdict, model: SOL };
      });
    };
    const trySolFirst = async (key: string) => {
      if (verification && Date.now() < skipUntil) {
        metrics.visionAttempts.inc({ task, provider: "sol", result: "bypassed" });
        return;
      }
      try {
        const answer = await askSol(key);
        timeouts = 0;
        return answer;
      } catch (err) {
        // Protect the next queued person immediately. Keep a short first pause for isolated slow answers.
        timeouts = err instanceof VisionFailure && err.reason === "timeout" ? timeouts + 1 : 0;
        if (verification && timeouts) skipUntil = Date.now() + (timeouts === 1 ? 15_000 : 120_000);
      }
    };
    if (typeof solKey === "string" && solKey) {
      const answer = await trySolFirst(solKey);
      if (answer) return answer;
    } else if (solKey === null) {
      metrics.visionAttempts.inc({ task, provider: "sol", result: "unavailable" });
    }
    const askClaude = (ms: number) => attempt(task, "claude", ms, async (signal) => {
      const response = await client.messages.parse({
        model,
        system: cameraPrompt(task),
        max_tokens: task === "delivery" || task === "reminder" ? 1024 : 2048,
        output_config: { effort: "low", format: zodOutputFormat(schema) },
        ...(thinking === "disabled" ? { thinking: { type: "disabled" as const } } : {}),
        messages: [{ role: "user", content: [
          ...images.map((b) => ({
            type: "image" as const,
            source: { type: "base64" as const, media_type: "image/jpeg" as const, data: b.toString("base64") },
          })),
          { type: "text", text },
        ] }],
      }, { signal });
      if (response.stop_reason !== "end_turn") throw new VisionFailure(false, response.stop_reason === "refusal" ? "refusal" : "incomplete");
      return { ...validate(response.parsed_output), model };
    });
    let retried = false;
    const checkClaude = async (limit: number) => {
      // One short retry inside this check, without resending to Sol or waiting out a provider cooldown
      // in the serial queue. Further failures go back to the normal persisted retry schedule.
      const started = Date.now();
      try {
        return await askClaude(limit);
      } catch (err) {
        if (!(err instanceof VisionFailure && err.transient && !err.retrySeconds &&
          (err.reason === "transport" || err.reason.startsWith("http_5"))) || Date.now() - started > 2000) throw err;
        await new Promise((resolve) => setTimeout(resolve, 500));
        const remaining = limit - (Date.now() - started);
        if (remaining <= 0) throw new VisionFailure(true, "timeout");
        retried = true;
        return askClaude(remaining);
      }
    };
    // Only a timeout followed by a working backup opens this per-model circuit.
    // Never bypass the last provider. If Sol also breaks, probe Claude immediately.
    if (backup && verification && performance.now() < claudeProbeAt) {
      try {
        const answer = await askSol(backup);
        metrics.visionAttempts.inc({ task, provider: "claude", result: "bypassed" });
        return answer;
      } catch {
        claudeProbeAt = 0;
        return checkClaude(RECOVERY_MS);
      }
    }
    try {
      return await checkClaude(claudeLimit);
    } catch (err) {
      // A refusal, bad request or invalid output is not permission to share pictures.
      // If both fail, preserve Claude's transient classification and Retry-After.
      if (!backup || !(err instanceof VisionFailure && err.transient)) throw err;
      try {
        const answer = await askSol(backup);
        if (verification && err.reason === "timeout") claudeProbeAt = performance.now() + 15_000;
        return answer;
      } catch {
        // A short primary deadline assumes Sol can answer. If it cannot, give the
        // same inputs one longer Claude attempt using the unused retry slot.
        // Do not retry throttling, override Retry-After or send to Sol again.
        if (err.reason === "timeout" && !retried) return askClaude(RECOVERY_MS);
        throw err;
      }
    }
  };
}
