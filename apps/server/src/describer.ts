import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod/v4";
import { approachFacts, type Approach } from "./approach.js";

// Second-stage check for one detection: is the detected thing really there, what is it, and one sentence on what
// happened. The prompt is the "generic" variant from phase 0 (eval/bench/claude_verify.py): naming look-alikes
// ("there are decorations on the porch") made the model reject real people, so the camera note says what the
// camera covers and nothing about what to ignore.

export const DescribeResult = z.object({
  is_real: z.boolean(),
  actual: z.enum(["person", "dog", "cat", "other_animal", "car", "package", "object_or_decoration", "unclear"]),
  description: z.string(),
});
export type DescribeResult = z.infer<typeof DescribeResult>;

export interface DescribeInput {
  label: string; // detector's label: "person", "dog", "car", ...
  score: number | null;
  cameraNote: string;
  frame: Buffer; // whole frame with the detection boxed (JPEG)
  closeup: Buffer; // crop around the detection (JPEG)
  approach?: Approach & { pictured: number }; // a person's size over time (approach.ts), on cameras that measure it
}

export interface Describer {
  model: string;
  describe(input: DescribeInput): Promise<DescribeResult>;
}

const LABEL: Record<string, string> = {
  person: "person",
  dog: "dog",
  cat: "cat",
  car: "car or truck",
  package: "package",
};

export function prompt(input: Omit<DescribeInput, "frame" | "closeup">): string {
  const what = LABEL[input.label] ?? input.label.replace(/_/g, " ");
  const conf = input.score == null ? "" : ` (confidence ${input.score.toFixed(2)})`;
  return [
    `This is a home security camera covering ${input.cameraNote}. An object detector outlined an area of the frame and`,
    `says it shows a ${what}${conf}. Image 1 is the whole frame with the outlined area; image 2 is a close-up of that area.`,
    `Night frames are infrared.`,
    `Is there really a ${what} in the outlined area? Set is_real to true only if a real, live one is actually there`,
    `(photos, reflections, statues, decorations and look-alike objects don't count; a parked car does count as a car).`,
    `Set actual to the main thing really in the outlined area (a person carrying a parcel is a person).`,
    ...(input.approach ? [approachFacts(input.approach, input.approach.pictured)] : []),
    `Set description to one plain sentence (at most 25 words) saying what happens in the frame, for a person`,
    `scrolling their camera history. Describe what you see; don't guess identities or intentions.`,
  ].join(" ");
}

export function claudeDescriber(apiKey: string, model = "claude-haiku-5-5", thinking: "adaptive" | "disabled" = "adaptive"): Describer {
  const client = new Anthropic({ apiKey, maxRetries: 2, timeout: 60_000 });
  return {
    model,
    async describe(input) {
      const jpeg = (b: Buffer) => ({
        type: "image" as const,
        source: { type: "base64" as const, media_type: "image/jpeg" as const, data: b.toString("base64") },
      });
      const response = await client.messages.parse({
        model,
        max_tokens: 2048,
        output_config: { effort: "low", format: zodOutputFormat(DescribeResult) },
        ...(thinking === "disabled" ? { thinking: { type: "disabled" as const } } : {}),
        messages: [{ role: "user", content: [jpeg(input.frame), jpeg(input.closeup), { type: "text", text: prompt(input) }] }],
      });
      if (response.stop_reason === "refusal") throw new DescribeRefused(response.stop_details?.category ?? null);
      if (!response.parsed_output) throw new Error(`no parsed output (stop_reason ${response.stop_reason})`);
      return response.parsed_output;
    },
  };
}

export class DescribeRefused extends Error {
  constructor(public category: string | null) {
    super(`refused${category ? ` (${category})` : ""}`);
  }
}

/** Transient failures are retried on a later pass; anything else is recorded as failed for that moment. */
export function isTransient(err: unknown): boolean {
  return (
    err instanceof Anthropic.RateLimitError ||
    err instanceof Anthropic.InternalServerError ||
    err instanceof Anthropic.APIConnectionError ||
    (err instanceof Anthropic.APIError && (err.status === 529 || err.status === 408))
  );
}

// Alerts described in words (watches.ts): CLIP proposes a close-up that looks like what someone asked to hear about;
// on cameras Claude checks, Claude confirms it before the push. Same two pictures as the verifier, same "outlined area"
// wording (never "box": Claude once read that as a cardboard box).

export const MatchResult = z.object({
  matches: z.boolean(),
  description: z.string(),
});
export type MatchResult = z.infer<typeof MatchResult>;

export interface MatchInput {
  text: string; // what the person asked to be told about, in their words
  cameraNote: string;
  frame: Buffer;
  closeup: Buffer;
}

export interface Matcher {
  model: string;
  match(input: MatchInput): Promise<MatchResult>;
}

export function matchPrompt(input: Omit<MatchInput, "frame" | "closeup">): string {
  return [
    `This is a home security camera covering ${input.cameraNote}. Image 1 is the whole frame with an outlined area;`,
    `image 2 is a close-up of that area. Night frames are infrared. Someone asked to be alerted when the camera sees:`,
    `"${input.text.replace(/["\n]/g, " ").slice(0, 100)}".`,
    `Does the outlined area show that? Set matches to true only if it clearly does; when unsure, false.`,
    `Set description to one plain sentence (at most 25 words) saying what happens in the frame, for a person`,
    `scrolling their camera history. Describe what you see; don't guess identities or intentions.`,
  ].join(" ");
}

export function claudeMatcher(apiKey: string, model = "claude-haiku-5-5"): Matcher {
  const client = new Anthropic({ apiKey, maxRetries: 2, timeout: 60_000 });
  return {
    model,
    async match(input) {
      const jpeg = (b: Buffer) => ({
        type: "image" as const,
        source: { type: "base64" as const, media_type: "image/jpeg" as const, data: b.toString("base64") },
      });
      const response = await client.messages.parse({
        model,
        max_tokens: 2048,
        output_config: { effort: "low", format: zodOutputFormat(MatchResult) },
        messages: [{ role: "user", content: [jpeg(input.frame), jpeg(input.closeup), { type: "text", text: matchPrompt(input) }] }],
      });
      if (response.stop_reason === "refusal") throw new DescribeRefused(response.stop_details?.category ?? null);
      if (!response.parsed_output) throw new Error(`no parsed output (stop_reason ${response.stop_reason})`);
      return response.parsed_output;
    },
  };
}
