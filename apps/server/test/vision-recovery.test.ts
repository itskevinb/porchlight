import { afterEach, expect, it, vi } from "vitest";
import { claudeDescriber, claudeMatcher } from "../src/describer.js";
import { createVerifier } from "../src/verifier.js";
import { VerdictStore } from "../src/verdicts.js";
import { memorySource, moment } from "./memory-source.js";
import { camera } from "./fixtures.js";

// Mock below the SDK so that retries, headers and structured parsing are exercised together.
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(delay: number, failures: number, sol = true) {
  vi.useFakeTimers();
  const start = Date.now();
  const calls: number[] = [];
  const elapsed = () => Date.now() - start;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (String(url).startsWith("https://api.openai.com/")) return new Response(null, { status: 503 });
    calls.push(elapsed());
    if (calls.length <= failures) return Response.json({ type: "error", error: { type: "overloaded_error", message: "busy" } }, { status: 529 });
    await new Promise((resolve) => setTimeout(resolve, delay));
    const match = String(init.body).includes("matches");
    const verdict = match ? { matches: true, description: "A person." } : { is_real: true, actual: "person", description: "A person." };
    return Response.json({ type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(verdict) }] });
  }));
  const m = moment({ id: "a", key: "first", cameraId: "porch", start: 100, end: 101, eventIds: ["first"] });
  const store = new VerdictStore(null);
  const delivered: number[] = [];
  const verifier = createVerifier({
    cameras: [camera("porch", "Porch", { describe: true })], source: memorySource([m]), store,
    describer: claudeDescriber("fake", "sonnet", "adaptive", sol ? "fake-sol" : undefined),
    maxPerHour: 10, now: () => 105 + elapsed() / 1000, log: () => {},
    onVerdict: async () => { delivered.push(elapsed()); },
  });
  return { verifier, delivered, calls, store, m };
}

it.each([true, false])("recovers a fast 529 before presence expires (Sol configured %s)", async (sol) => {
  const { verifier, delivered, calls } = setup(1800, 1, sol);
  const tick = verifier.tick();
  await vi.advanceTimersByTimeAsync(3000);
  await tick;
  expect(calls).toEqual([0, 500]);
  expect(delivered).toEqual([2300]);
});

it("delivers a valid ten-second fallback once", async () => {
  const { verifier, delivered } = setup(10000, 0);
  const tick = verifier.tick();
  await vi.advanceTimersByTimeAsync(11000);
  await tick;
  expect(delivered).toEqual([10000]);
  expect(await verifier.tick()).toBe(0);
});

it("keeps a ten-second watch answer", async () => {
  setup(10000, 0);
  const answer = claudeMatcher("fake", "sonnet", "fake-sol").match({
    text: "person", cameraNote: "test", frame: Buffer.from("frame"), closeup: Buffer.from("crop"),
  });
  const done = expect(answer).resolves.toMatchObject({ matches: true });
  await vi.advanceTimersByTimeAsync(11000);
  await done;
});

it("a new key gets a fresh check during another track's backoff", async () => {
  const { verifier, m, store, delivered } = setup(100, 2);
  const first = verifier.tick();
  await vi.advanceTimersByTimeAsync(1000);
  await first;
  expect(store.get("a")?.status).toBe("failed");
  expect(await verifier.tick()).toBe(0);
  m.key = "second";
  m.eventIds.unshift("second");
  const second = verifier.tick();
  await vi.advanceTimersByTimeAsync(500);
  await second;
  expect(store.get("a")).toMatchObject({ status: "verified", track: "second" });
  expect(delivered).toEqual([1100]);
});

it.each(["headers", "body"])("aborts an SDK hang waiting for %s before Sol sees the same masked inputs", async stage => {
  vi.useFakeTimers();
  const images = [Buffer.from("masked-frame"), Buffer.from("masked-crop")];
  let signal: AbortSignal | undefined;
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (String(url).startsWith("https://api.openai.com/")) {
      calls.push(signal?.aborted ? "sol after abort" : "unexpected overlap");
      expect(body.input[0].content.slice(0, 2).map((i: any) => i.image_url)).toEqual(
        images.map(b => "data:image/jpeg;base64," + b.toString("base64")));
      return Response.json({ model: "gpt-6.2-sol", status: "completed", output: [{
        type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: JSON.stringify({ is_real: true, actual: "person", description: "One person." }) }],
      }] });
    }
    calls.push("claude");
    signal = init.signal!;
    expect(body.messages[0].content.slice(0, 2).map((i: any) => i.source.data)).toEqual(images.map(b => b.toString("base64")));
    if (stage === "headers") return new Promise(() => {});
    return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{")); } }),
      { headers: { "content-type": "application/json" } });
  }));
  const result = claudeDescriber("fake", "sonnet", "adaptive", { fallback: "fake-sol" }).describe({
    cameraNote: "test", frame: images[0], closeup: images[1], label: "person", score: 0.9,
  });
  await vi.advanceTimersByTimeAsync(4999);
  expect(calls).toEqual(["claude"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toMatchObject({ model: "gpt-6.2-sol" });
  expect(calls).toEqual(["claude", "sol after abort"]);
});
