import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod/v4";
import { metrics } from "./metrics.js";
import { timedFetch, type Stages } from "./visiontiming.js";
import Anthropic from "@anthropic-ai/sdk";

export const SOL = "gpt-6.2-sol";
const SOL_MS = 2000; // 32/35 matched shadow checks finished within 2 s. Never send a speculative second request.
const CLAUDE_MS = 60_000; // Same bound with or without Sol, including one quick retry.
type Task = "verification" | "match" | "delivery" | "reminder";
// undefined = Claude only, null = Sol configured but unavailable.
export type SolKey = string | null | undefined;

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
  let timeouts = 0, skipUntil = 0;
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
    if (solKey && verification && Date.now() < skipUntil) {
      metrics.visionAttempts.inc({ task, provider: "sol", result: "bypassed" });
    } else if (solKey) {
      try {
        // Spend only time saved by polling an idle verifier sooner. Keep 2.25 s
        // for Claude out of the five seconds, and never extend a recovery probe.
        const saved = idleSince === undefined || timeouts ? 0 :
          Math.max(0, Math.min(250, Math.floor(750 - (performance.now() - idleSince))));
        const answer = await attempt(task, "sol", packageCheck ? 15_000 : verification ? SOL_MS + saved : 3500, async (signal, stages, elapsed) => {
          const { $schema, ...json } = schema.toJSONSchema();
          const body = JSON.stringify({
            model: SOL, store: false, service_tier: "default", reasoning: { effort: "low" }, max_output_tokens: 512,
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
            headers: { Authorization: `Bearer ${solKey}`, "Content-Type": "application/json" },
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
        timeouts = 0;
        return answer;
      } catch (err) {
        // Protect the next queued person immediately. Keep a short first pause for isolated slow answers.
        timeouts = err instanceof VisionFailure && err.reason === "timeout" ? timeouts + 1 : 0;
        if (verification && timeouts) skipUntil = Date.now() + (timeouts === 1 ? 15_000 : 120_000);
      }
    } else if (solKey === null) {
      metrics.visionAttempts.inc({ task, provider: "sol", result: "unavailable" });
    }
    const askClaude = (ms: number) => attempt(task, "claude", ms, async (signal) => {
      const response = await client.messages.parse({
        model,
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
    // One short retry inside this check, without resending to Sol or waiting out a provider cooldown
    // in the serial queue. Further failures go back to the normal persisted retry schedule.
    const started = Date.now();
    try {
      return await askClaude(CLAUDE_MS);
    } catch (err) {
      if (!(err instanceof VisionFailure && err.transient && !err.retrySeconds &&
        (err.reason === "transport" || err.reason.startsWith("http_5"))) || Date.now() - started > 2000) throw err;
      await new Promise((resolve) => setTimeout(resolve, 500));
      const remaining = CLAUDE_MS - (Date.now() - started);
      if (remaining <= 0) throw new VisionFailure(true, "timeout");
      return askClaude(remaining);
    }
  };
}
