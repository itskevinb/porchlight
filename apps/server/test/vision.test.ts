import { createNotifier } from "../src/notifier.js";
import { solRoute, type SolKey } from "../src/vision.js";
import { cameraPrompt, evidenceRule } from "../src/camera-prompt.js";
import { reminderPrompt } from "../src/packages.js";
import { createDoorbell } from "../src/doorbell.js";
import { createHomeAssistant } from "../src/homeassistant.js";
import { createPresence } from "../src/presence.js";
import { ZoneStore } from "../src/zones.js";
import type { MqttOptions } from "../src/mqttwire.js";
import type { CameraConfig } from "../src/config.js";
import { camera } from "./fixtures.js";
import Anthropic from "@anthropic-ai/sdk";
import { Messages } from "@anthropic-ai/sdk/resources/messages";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { perCamera } from "../src/claudemodel.js";
import { claudeDescriber, claudeMatcher } from "../src/describer.js";
import { claudeDeliveryJudge } from "../src/deliveries.js";
import { render } from "../src/metrics.js";
import { createVerifier } from "../src/verifier.js";
import { VerdictStore } from "../src/verdicts.js";
import { memorySource, moment } from "./memory-source.js";

const input = { cameraNote: "synthetic-note", frame: Buffer.from("frame"), closeup: Buffer.from("crop"), label: "person", score: 0.9 };
const negative = { is_real: false, actual: "object_or_decoration", description: "A sign." };
const positive = { is_real: true, actual: "person", description: "A person walks." };
const message = (answer: unknown) => ({
  type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify(answer) }],
});
const sol = (answer: unknown) => Response.json({ model: "gpt-6.2-sol", status: "completed", output: [{ type: "reasoning" }, message(answer)] });
const fallback = (parsed_output: unknown) => ({ stop_reason: "end_turn", parsed_output });
const request = vi.fn();
const parse = vi.fn();
const describe = () => claudeDescriber("fake-claude", "sonnet", "adaptive", "fake-sol").describe(input);
const backup = { fallback: "fake-sol" };
const cameras = ["porch", "yard"].map((id) => ({ id, name: id, live: { tile: id, full: id }, describe: true }));
const config = parseConfig({ cameras, visionPrimary: "sol", claude: { model: "sonnet", cameras: { yard: "haiku" } } });

beforeEach(() => {
  vi.stubGlobal("fetch", request.mockReset());
  vi.spyOn(Messages.prototype, "parse").mockImplementation(parse.mockReset());
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("defaults to Claude, supports explicit rollback and skips Sol with an absent credential", async () => {
  expect(parseConfig({ cameras }).visionPrimary).toBe("claude");
  expect(parseConfig({ cameras, visionPrimary: "claude" }).visionPrimary).toBe("claude");
  expect(config.visionPrimary).toBe("sol");
  parse.mockResolvedValue(fallback(positive));
  for (const key of [undefined, null]) {
    expect(await claudeDescriber("fake", "sonnet", "adaptive", key).describe(input)).toMatchObject({ model: "sonnet" });
  }
  expect(request).not.toHaveBeenCalled();
  expect(render()).toMatch(/provider="sol",result="unavailable",task="verification"\} [1-9]/);
});

it("sends only the two ordered JPEGs and short prompt with strict non-stored Sol settings, honoring negatives", async () => {
  request.mockResolvedValue(sol(negative));
  expect(await describe()).toEqual({ ...negative, model: "gpt-6.2-sol" });
  const [url, init] = request.mock.calls[0];
  expect(url).toBe("https://api.openai.com/v1/responses");
  expect(init).toMatchObject({ redirect: "error", headers: { Authorization: "Bearer fake-sol" } });
  const body = JSON.parse(init.body);
  expect(body).toMatchObject({ model: "gpt-6.2-sol", store: false, service_tier: "default", max_output_tokens: 512,
    reasoning: { effort: "low" }, text: { format: { name: "verification", strict: true, schema: { additionalProperties: false } } } });
  expect(body.input[0].content).toEqual([
    ...[input.frame, input.closeup].map((b) => ({ type: "input_image", detail: "high", image_url: "data:image/jpeg;base64," + b.toString("base64") })),
    { type: "input_text", text: expect.stringContaining("at most 25 words") },
  ]);
  expect(parse).not.toHaveBeenCalled();
});

it("keeps negative watch and package decisions and the separate reminder question", async () => {
  const pair = { before: input.frame, after: input.closeup, cameraNote: input.cameraNote };
  const nothing = { left: false, taken: false, description: "Nothing left or taken." };
  request.mockResolvedValueOnce(sol({ matches: false, description: "A sign." })).mockResolvedValueOnce(sol(nothing)).mockResolvedValueOnce(sol(nothing));
  expect(await claudeMatcher("fake", "sonnet", "fake-sol").match({ ...input, text: "a bike" })).toMatchObject({ matches: false });
  const judge = claudeDeliveryJudge("fake", "sonnet", "fake-sol");
  expect(await judge.judge(pair)).toEqual({ ...nothing, model: "gpt-6.2-sol" });
  await judge.judge({ ...pair, prompt: "Still there?" });
  expect(JSON.parse(request.mock.calls[2][1].body).input[0].content[2].text).toBe("Still there?");
  expect(parse).not.toHaveBeenCalled();
});

it("routes outages to the right camera model for each task", async () => {
  request.mockRejectedValue(new Error("offline"));
  const pick = perCamera(config.claude, (model) => claudeDescriber("fake", model, "adaptive", "fake-sol"));
  parse.mockResolvedValue(fallback(positive));
  for (const cam of config.cameras) expect((await pick(cam).describe(input)).model).toBe(cam.id === "yard" ? "haiku" : "sonnet");
  parse.mockResolvedValueOnce(fallback({ matches: false, description: "A sign." }))
    .mockResolvedValueOnce(fallback({ left: true, taken: false, description: "A box." }));
  await claudeMatcher("fake", "haiku", "fake-sol").match({ ...input, text: "watch" });
  await claudeDeliveryJudge("fake", "sonnet", "fake-sol").judge({ before: input.frame, after: input.closeup, cameraNote: "test" });
  expect(parse.mock.calls.map(([p]) => p.model)).toEqual(["sonnet", "haiku", "haiku", "sonnet"]);
});

it("falls back exactly once for HTTP errors, invalid envelopes, refusals and non-strict answers", async () => {
  parse.mockResolvedValue(fallback(positive));
  const invalid = [
    new Response("private", { status: 429 }), new Response("bad JSON"),
    Response.json({ model: "unexpected", status: "completed", output: [message(negative)] }),
    Response.json({ model: "gpt-6.2-sol", status: "incomplete", output: [message(negative)] }),
    Response.json({ model: "gpt-6.2-sol", status: "completed", output: [message(negative), message(positive)] }),
    Response.json({ model: "gpt-6.2-sol", status: "completed", output: [{ ...message(positive), content: [{ type: "refusal" }] }] }),
    sol({ ...negative, description: " " }), sol({ ...negative, extra: true }), sol({ ...negative, is_real: "false" }),
  ];
  for (const response of invalid) {
    request.mockResolvedValueOnce(response);
    expect(await describe()).toEqual({ ...positive, model: "sonnet" });
  }
  expect(parse).toHaveBeenCalledTimes(invalid.length);
});

function verifier(solKey: SolKey = "fake-sol", clock = () => 1800000000) {
  const now = 1800000000;
  const source = memorySource([moment({ id: "a", cameraId: "porch", start: now - 40, end: now - 10, severity: "alert", objects: ["person"], eventIds: ["ev-a"] })]);
  const store = new VerdictStore(null);
  const onVerdict = vi.fn(async () => {});
  const log = vi.fn();
  const v = createVerifier({ cameras: config.cameras, source, store, now: clock, maxPerHour: 10, onVerdict, log,
    describer: claudeDescriber("fake-claude", "sonnet", "adaptive", solKey || undefined) });
  return { v, store, onVerdict, log };
}

it("persists a Sol rejection as hushed with the answering model and never asks for a second opinion", async () => {
  request.mockResolvedValue(sol(negative));
  const { v, store } = verifier();
  await v.tick();
  expect(store.get("a")).toMatchObject({ status: "hushed", model: "gpt-6.2-sol" });
  expect(parse).not.toHaveBeenCalled();
});

it("aborts a stalled body, counts one check and ignores a late positive after fallback", async () => {
  vi.useFakeTimers();
  const late = Promise.withResolvers<unknown>();
  request.mockResolvedValue({ ok: true, json: () => late.promise });
  parse.mockResolvedValue(fallback(positive));
  const { v, store, onVerdict } = verifier();
  const tick = v.tick();
  await vi.advanceTimersByTimeAsync(1999);
  expect(parse).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(request.mock.calls[0][1].signal.aborted).toBe(true);
  expect(await tick).toBe(1);
  late.resolve(await sol(positive).json());
  expect(await v.tick()).toBe(0);
  expect(store.get("a")).toMatchObject({ model: "sonnet", status: "verified" });
  expect(onVerdict).toHaveBeenCalledTimes(1);
  expect(render()).toMatch(/provider="sol",result="timeout",task="verification"\} [1-9]/);
});

it("bounds both hangs to 62s and preserves the existing transient retry classification", async () => {
  vi.useFakeTimers();
  request.mockReturnValue(new Promise(() => {}));
  parse.mockReturnValue(new Promise(() => {}));
  const done = expect(describe()).rejects.toMatchObject({ transient: true });
  await vi.advanceTimersByTimeAsync(62000);
  await done;
  expect(parse.mock.calls[0][1].signal.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("rejects invalid or truncated fallback output without another request", async () => {
  request.mockRejectedValue(new Error("offline"));
  parse.mockResolvedValueOnce(fallback({ ...negative, is_real: "false" }))
    .mockResolvedValueOnce({ ...fallback(positive), stop_reason: "max_tokens" });
  await expect(describe()).rejects.toThrow("Camera vision unavailable");
  await expect(describe()).rejects.toThrow("Camera vision unavailable");
  expect(parse).toHaveBeenCalledTimes(2);
});

it("never notifies or records private provider diagnostics when both fail", async () => {
  request.mockRejectedValue(new Error("fake-sol synthetic-note"));
  parse.mockRejectedValue(new Error("fake-claude private-body"));
  const { v, store, onVerdict, log } = verifier();
  await v.tick();
  expect(onVerdict).not.toHaveBeenCalled();
  expect(store.get("a")).toMatchObject({ status: "failed", description: "Camera vision unavailable" });
  expect(JSON.stringify([log.mock.calls, store.get("a"), render()])).not.toMatch(/fake-sol|synthetic-note|fake-claude|private-body/);
  expect(render()).toMatch(/provider="claude",result="failed",task="verification"\} [1-9]/);
});

it.each([
  ["default", undefined, 429], ["rollback", "claude", 529], ["Sol outage", "sol", 429],
] as const)("recovers after temporary overload on %s without exhausting the verifier", async (_, primary, status) => {
  const key = parseConfig({ cameras, visionPrimary: primary }).visionPrimary === "sol" ? "fake-sol" : "";
  let elapsed = 0;
  request.mockRejectedValue(new Error("offline"));
  const failure = Anthropic.APIError.generate(status, {}, "private", new Headers({ "retry-after": "20" }));
  parse.mockImplementation(async () => {
    if (elapsed < 20) throw failure;
    return fallback(positive);
  });
  const { v, store, onVerdict } = verifier(key, () => 1800000000 + elapsed);
  for (; elapsed <= 20; elapsed++) await v.tick();
  expect(store.get("a")?.status).toBe("verified");
  expect(parse).toHaveBeenCalledTimes(2);
  expect(onVerdict).toHaveBeenCalledTimes(1);
  if (!key) expect(request).not.toHaveBeenCalled();
});

// Compare primary delays against Claude alone and the previous Sol-first path.
const gateCases: [SolKey, number, number, boolean][] = [
  ["fake-sol", 1500, 0, false], ["fake-sol", 1800, 0, false], ["fake-sol", 2200, 0, false],
  ["fake-sol", 1800, 1000, false], ["fake-sol", 2200, 1000, true],
];
for (const route of ["", backup]) {
  gateCases.push([route, 2200, 1000, false], [route, 3900, 1000, false], [route, 4100, 1000, true]);
}
it.each(gateCases)("route %j, %i ms Claude hush and %i ms queue preserve the HA and bell policy", async (route, delay, queue, unchecked) => {
    vi.useFakeTimers();
    request.mockReturnValue(new Promise(() => {}));
    parse.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(fallback(negative)), delay)));
    const { v, store } = verifier(route);
    let now = 1_795_000_000;
    const porch = camera("front_porch", "Front porch", { detect: { stream: "porch_cam" }, describe: true, onlyInZones: [], alerts: { labels: ["person"] } } as Partial<CameraConfig>);
    const track = { id: "skeleton", camera: "front_porch", label: "person", start: now, end: null, score: 0.7, box: [0, 0, 1, 1] as [number, number, number, number], zones: [] };
    const presence = createPresence({
      cameras: [porch], zones: new ZoneStore(null), holdSeconds: 30, verifyTimeoutSeconds: 5, now: () => now, log: () => {},
      tracks: () => [track],
      moments: async () => [{ id: "skeleton", cameraId: "front_porch", end: null, eventIds: ["skeleton"], objects: ["person"], severity: "alert", verdict: store.get("a") }],
      claudeChecks: () => true,
    });
    const sent: { topic: string; payload: string }[] = [];
    let mo: MqttOptions | null = null;
    createHomeAssistant({
      presence, cameras: [porch], url: "mqtt://b.invalid", topicPrefix: "porchlight", discoveryPrefix: "homeassistant", enabled: true, stateFile: null, log: () => {},
      ready: presence.tick(),
      mqtt: (o) => ((mo = o), { publish: (topic, payload) => (sent.push({ topic, payload }), true), end: async () => {}, connected: true, status: () => ({ broker: "b", secure: false, connected: true, lastError: null }) }),
    });
    await vi.advanceTimersByTimeAsync(0);
    mo!.onConnect!();

    const ring = vi.fn(async () => new Response(null, { status: 202 }));
    const bell = createDoorbell({ presence, camera: porch.id, url: "https://example.invalid", token: "fake",
      repeatSeconds: 10, timeoutSeconds: 5, fetch: ring, now: () => now, log: () => {} });
    bell.start();
    await vi.advanceTimersByTimeAsync(queue);
    now += queue / 1000;
    const verdict = v.tick();
    for (let i = 0; i < 7; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      now++;
      await presence.tick();
    }
    await verdict;
    bell.stop();
    expect(store.get("a")?.status).toBe("hushed");
    expect(request).toHaveBeenCalledTimes(route === "fake-sol" ? 1 : 0);
    expect(sent.filter((x) => x.topic.endsWith("/person")).map((x) => x.payload)).toEqual(unchecked ? ["OFF", "ON", "OFF"] : ["OFF"]);
    expect(ring).toHaveBeenCalledTimes(unchecked ? 1 : 0);
});

it("bypasses Sol for two minutes after consecutive verifier hangs, then probes again", async () => {
  vi.useFakeTimers();
  const d = claudeDescriber("fake", "sonnet", "adaptive", "fake-sol");
  request.mockReturnValue(new Promise(() => {}));
  parse.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(fallback(negative)), 4300)));
  for (const ms of [6300, 4300, 6300, 4300]) {
    if (ms === 6300) await vi.advanceTimersByTimeAsync(15000);
    const result = d.describe(input);
    await vi.advanceTimersByTimeAsync(ms);
    expect(await result).toMatchObject({ model: "sonnet" });
  }
  expect(request).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(120000);
  request.mockResolvedValueOnce(sol(negative));
  expect(await d.describe(input)).toMatchObject({ model: "gpt-6.2-sol" });
});

it.each([undefined, "Still there?"])("allows 15 s then 60 s for package pictures (%s)", async (prompt) => {
  vi.useFakeTimers();
  request.mockReturnValue(new Promise(() => {}));
  parse.mockReturnValue(new Promise(() => {}));
  const answer = claudeDeliveryJudge("fake", "sonnet", "fake-sol").judge({
    before: input.frame, after: input.closeup, cameraNote: "test", prompt,
  });
  const done = expect(answer).rejects.toMatchObject({ transient: true });
  await vi.advanceTimersByTimeAsync(14999);
  expect(parse).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60000);
  expect(parse.mock.calls[0][1].signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await done;
});

it("rate limits status warnings and suppresses error bodies and credentials", async () => {
  vi.useFakeTimers();
  vi.advanceTimersByTime(120000);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  request.mockImplementation(async () => new Response("private-body", { status: 401 }));
  parse.mockRejectedValue(Anthropic.APIError.generate(403, {}, "private-body", new Headers()));
  for (let n = 0; n < 2; n++) await expect(describe()).rejects.toThrow("Camera vision unavailable");
  expect(warn.mock.calls).toEqual([["[vision] sol http_401 (verification)"], ["[vision] claude http_403 (verification)"]]);
});

it("spaces headerless overload retries at ten then thirty seconds", async () => {
  vi.useFakeTimers();
  let elapsed = 0;
  const calls: number[] = [];
  parse.mockImplementation(async () => {
    calls.push(elapsed);
    if (elapsed < 40) throw Anthropic.APIError.generate(529, {}, "private", new Headers());
    return fallback(positive);
  });
  const { v, onVerdict } = verifier("", () => 1800000000 + elapsed);
  for (; elapsed <= 40; elapsed++) {
    const tick = v.tick();
    await vi.advanceTimersByTimeAsync(1000);
    await tick;
  }
  expect(calls).toEqual([0, 0, 10, 10, 40]);
  expect(onVerdict).toHaveBeenCalledTimes(1);
});

it("keeps the 60 second Claude-only deadline after rollback", async () => {
  vi.useFakeTimers();
  parse.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(fallback(positive)), 9000)));
  const answer = claudeDescriber("fake", "sonnet").describe(input);
  await vi.advanceTimersByTimeAsync(9000);
  expect(await answer).toMatchObject({ model: "sonnet" });
  expect(request).not.toHaveBeenCalled();
});

it.each([1800, 1970])("keeps a healthy %i ms Sol answer without sending pictures twice", async (ms) => {
  vi.useFakeTimers();
  request.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(sol(negative)), ms)));
  const result = describe();
  await vi.advanceTimersByTimeAsync(ms);
  expect(await result).toMatchObject({ model: "gpt-6.2-sol", is_real: false });
  expect(parse).not.toHaveBeenCalled();
});

it("recovers from 45 seconds of throttling without immediately retrying a Retry-After", async () => {
  let elapsed = 0;
  const calls: number[] = [];
  request.mockRejectedValue(new Error("offline"));
  parse.mockImplementation(async () => {
    calls.push(elapsed);
    if (elapsed < 45) throw Anthropic.APIError.generate(429, {}, "private", new Headers({ "retry-after": "20" }));
    return fallback(positive);
  });
  const { v, onVerdict } = verifier("fake-sol", () => 1800000000 + elapsed);
  for (; elapsed <= 50; elapsed++) await v.tick();
  expect(calls).toEqual([0, 20, 50]);
  expect(onVerdict).toHaveBeenCalledTimes(1);
});

it.each([
  { route: undefined, times: [1400, 2800], calls: 0 },
  { route: backup, times: [1400, 2800], calls: 0 },
  { route: "fake-sol", times: [3400, 4800], calls: 1 },
])("two queued people with a hanging Sol and 1.4 s Claude calls on $route", async ({ route: key, times: expected, calls }) => {
  vi.useFakeTimers();
  const start = Date.now();
  const route = claudeDescriber("fake", "sonnet", "adaptive", key);
  request.mockReturnValue(new Promise(() => {}));
  parse.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(fallback(negative)), 1400)));
  const times: number[] = [];
  const run = async () => {
    for (let i = 0; i < 2; i++) {
      await route.describe(input);
      times.push(Date.now() - start);
    }
  };
  const checks = run();
  await vi.advanceTimersByTimeAsync(5000);
  await checks;
  expect(times).toEqual(expected);
  expect(request).toHaveBeenCalledTimes(calls);
});

it.each([
  // Poll delay, candidates, Sol reply, expected Sol budget, winning model.
  [1000, 1, 2150, 2000, "sonnet"], // previous cadence
  [500, 1, 2150, 2250, "gpt-6.2-sol"],
  [650, 1, 2150, 2100, "sonnet"],
  [500, 1, Infinity, 2250, "sonnet"],
  [500, 2, Infinity, 2000, "sonnet"],
] as const)("bounds idle credit after %i ms with %i waiting and %i ms Sol", async (poll, count, reply, limit, winner) => {
  vi.useFakeTimers();
  const moments: ReturnType<typeof moment>[] = [];
  const source = memorySource(moments);
  const store = new VerdictStore(null);
  const onVerdict = vi.fn(async () => {});
  const log = vi.fn();
  const v = createVerifier({ cameras: config.cameras, source, store, maxPerHour: 10, onVerdict, log,
    describer: claudeDescriber("fake", "sonnet", "adaptive", "fake-sol") });
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  request.mockImplementation(() => new Promise(resolve => {
    if (Number.isFinite(reply)) setTimeout(() => resolve(sol(positive)), reply);
  }));
  parse.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(fallback(positive)), 1400)));
  await v.tick();
  const start = Date.now() / 1000;
  for (let i = 0; i < count; ++i) moments.push(moment({ id: String(i), cameraId: "porch", start, end: start, eventIds: [String(i)] }));
  await vi.advanceTimersByTimeAsync(poll);
  const tick = v.tick();
  await vi.advanceTimersByTimeAsync(Math.min(reply, limit) - 1);
  expect(parse).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(parse).toHaveBeenCalledTimes(winner === "sonnet" ? 1 : 0);
  await vi.advanceTimersByTimeAsync(1400 * count);
  expect(await tick).toBe(count);
  expect(store.get("0")?.model).toBe(winner);
  expect(onVerdict).toHaveBeenCalledTimes(count);
  expect(request).toHaveBeenCalledTimes(1);
  if (count === 2) {
    expect(parse).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("queue_ms=3400"));
  }
  const timing = JSON.parse(info.mock.calls[0][1]);
  expect(timing).toMatchObject({ provider: "sol", limit, total: Math.min(reply, limit) });
  expect(JSON.stringify(info.mock.calls)).not.toMatch(/fake|jpeg|private|person walks|sonnet/i);
});

it("requires explicit consent even with a key, and runs Claude without a backup credential", async () => {
  const read = vi.fn(() => "fake-sol");
  for (const mode of [undefined, "claude"]) {
    expect(solRoute(parseConfig({ cameras, visionPrimary: mode }).visionPrimary, read)).toBeUndefined();
  }
  expect(read).not.toHaveBeenCalled();
  const mode = parseConfig({ cameras, visionPrimary: "claude-with-sol" }).visionPrimary;
  expect(solRoute(mode, read)).toEqual(backup);
  expect(solRoute("sol", read)).toBe("fake-sol");
  parse.mockResolvedValue(fallback(negative));
  await claudeDescriber("fake", "sonnet", "adaptive", solRoute(mode, () => null)).describe(input);
  expect(request).not.toHaveBeenCalled();
});

const pair = { before: input.frame, after: input.closeup, cameraNote: input.cameraNote };
const nothing = { left: false, taken: false, description: "Nothing left or taken." };
const noMatch = { matches: false, description: "A sign." };
const checks = () => [
  () => claudeDescriber("fake", "sonnet", "adaptive", backup).describe(input),
  () => claudeMatcher("fake", "sonnet", backup).match({ ...input, text: "a bike" }),
  () => claudeDeliveryJudge("fake", "sonnet", backup).judge(pair),
  () => claudeDeliveryJudge("fake", "sonnet", backup).judge({ ...pair, prompt: reminderPrompt("porch") }),
];
const tasks = ["verification", "match", "delivery", "reminder"] as const;
const answers = [negative, noMatch, nothing, nothing];

it("keeps primary decisions and sends only the corresponding camera guide and word cap", async () => {
  for (const [i, run] of checks().entries()) {
    parse.mockResolvedValueOnce(fallback(answers[i]));
    expect(await run()).toEqual({ ...answers[i], model: "sonnet" });
    const { system, messages } = parse.mock.calls[i][0];
    expect(system).toBe(cameraPrompt(tasks[i]));
    expect(system).toContain(evidenceRule);
    expect(system).toContain("Style applies only to description");
    const cap = i < 2 ? 25 : 20;
    expect(messages[0].content[2].text).toContain(`at most ${cap} words`);
    for (const example of system.split("this scene:\n")[1].split("\n")) {
      expect(example.split(" ").length).toBeLessThanOrEqual(cap);
    }
  }
  const pick = perCamera(config.claude, model => claudeDescriber("fake", model, "adaptive", backup));
  parse.mockResolvedValue(fallback({ ...negative, actual: "unclear" }));
  expect(await pick(config.cameras[1]).describe(input)).toMatchObject({ model: "haiku", actual: "unclear" });
  const { v, store } = verifier(backup);
  await v.tick();
  expect(store.get("a")).toMatchObject({ model: "sonnet", status: "unsure" });
  expect(request).not.toHaveBeenCalled();
});

const throttled = () => Anthropic.APIError.generate(429, {}, "private", new Headers({ "retry-after": "20" }));
it("uses one sequential Sol check per throttled task and honors its negatives", async () => {
  parse.mockRejectedValue(throttled());
  for (const [i, run] of checks().entries()) {
    request.mockResolvedValueOnce(sol(answers[i]));
    expect(await run()).toEqual({ ...answers[i], model: "gpt-6.2-sol" });
    expect(parse.mock.invocationCallOrder[i]).toBeLessThan(request.mock.invocationCallOrder[i]);
    const body = JSON.parse(request.mock.calls[i][1].body);
    expect(body).toMatchObject({ store: false, instructions: evidenceRule, text: { format: { name: tasks[i] } } });
  }
  expect(request).toHaveBeenCalledTimes(4);
  expect(parse).toHaveBeenCalledTimes(4);
});

it("does not send refusals, permanent failures or malformed decisions to a second provider", async () => {
  const route = claudeDescriber("fake", "sonnet", "adaptive", backup);
  parse.mockResolvedValueOnce({ stop_reason: "refusal" }).mockResolvedValueOnce(fallback({}))
    .mockRejectedValueOnce(Anthropic.APIError.generate(401, {}, "private", new Headers()));
  for (let n = 0; n < 3; n++) await expect(route.describe(input)).rejects.toMatchObject({ transient: false });
  expect(request).not.toHaveBeenCalled();
});

it("waits for Claude's quick retry, preserves cooldown when both fail and delivers once on recovery", async () => {
  vi.useFakeTimers();
  const error = Anthropic.APIError.generate(529, {}, "private", new Headers());
  parse.mockRejectedValueOnce(error).mockRejectedValueOnce(throttled()).mockResolvedValueOnce(fallback(positive));
  request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  let t = 1800000000;
  const { v, store, onVerdict } = verifier(backup, () => t);
  const tick = v.tick();
  await vi.advanceTimersByTimeAsync(499);
  expect(request).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await tick;
  expect(store.get("a")).toMatchObject({ status: "failed", attempts: 1, retryAt: t + 20 });
  t += 19;
  await v.tick();
  expect(onVerdict).not.toHaveBeenCalled();
  t++;
  await v.tick();
  expect(onVerdict).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(1);
  expect(parse).toHaveBeenCalledTimes(3);
});

it("aborts a hung primary before fallback and ignores a late positive", async () => {
  vi.useFakeTimers();
  const late = Promise.withResolvers<unknown>();
  parse.mockReturnValue(late.promise);
  request.mockResolvedValue(sol(positive));
  const { v, onVerdict, store } = verifier(backup);
  const tick = v.tick();
  await vi.advanceTimersByTimeAsync(4999);
  expect(request).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(parse.mock.calls[0][1].signal.aborted).toBe(true);
  await tick;
  late.resolve(fallback(positive));
  await v.tick();
  expect(store.get("a")).toMatchObject({ status: "verified", model: "gpt-6.2-sol" });
  expect(onVerdict).toHaveBeenCalledTimes(1);
});

it("keeps slow Claude answers and never skips Sol after backup timeouts", async () => {
  vi.useFakeTimers();
  const d = claudeDescriber("fake", "sonnet", "adaptive", backup);
  parse.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(fallback(negative)), 4900)))
    .mockRejectedValue(throttled());
  const slow = d.describe(input);
  await vi.advanceTimersByTimeAsync(4900);
  expect(await slow).toMatchObject({ model: "sonnet", is_real: false });
  expect(request).not.toHaveBeenCalled();
  request.mockReturnValue(new Promise(() => {}));
  for (let i = 0; i < 2; i++) {
    const failed = expect(d.describe(input)).rejects.toMatchObject({ transient: true, retrySeconds: 20 });
    await vi.advanceTimersByTimeAsync(8000);
    await failed;
  }
  request.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(sol(negative)), 2300)));
  for (let i = 0; i < 3; i++) {
    const result = d.describe(input);
    await vi.advanceTimersByTimeAsync(2300);
    expect(await result).toMatchObject({ model: "gpt-6.2-sol", is_real: false });
  }
  expect(request).toHaveBeenCalledTimes(5);
});

it.each([
  { outage: "Claude hang", expected: [6400, 7800, 9200, 10600, 12000, 13400], calls: 1 },
  { outage: "Sol 401", expected: [13200, 26400, 39600, 52800, 66000, 79200], calls: 12 },
])("delivers six simultaneous eligible alerts once through $outage, then recovers", async ({ outage, expected, calls }) => {
  vi.useFakeTimers();
  const start = Date.now();
  const now = () => Date.now() / 1000;
  const cam = camera("porch", "Porch", { describe: true, notify: { labels: ["person"] } });
  const moments = Array.from({ length: 6 }, (_, i) => moment({
    id: String(i), cameraId: cam.id, start: now(), end: null, eventIds: [String(i)],
  }));
  const sent: number[] = [];
  const ids = new Set<string>();
  const notifier = createNotifier({ now, log: () => {}, publicUrl: "https://example.invalid", cooldownSeconds: 0,
    channels: [async p => { sent.push(Date.now() - start); ids.add(p.moment_id); return 1; }] });
  const d = claudeDescriber("fake", "sonnet", "adaptive", backup);
  const v = createVerifier({ cameras: [cam], source: memorySource(moments), store: new VerdictStore(null),
    maxPerHour: 6, waitSeconds: 0, now, onVerdict: notifier.onVerdict, log: () => {}, describer: d });
  if (outage === "Claude hang") {
    parse.mockReturnValue(new Promise(() => {}));
    request.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(sol(positive)), 1400)));
  } else {
    parse.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(fallback(positive)), 8000)));
    request.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(new Response(null, { status: 401 })), 200)));
  }
  const tick = v.tick();
  await vi.advanceTimersByTimeAsync(380000);
  expect(await tick).toBe(6);
  expect(sent).toEqual(expected);
  expect(ids.size).toBe(6);
  expect(await v.tick()).toBe(0);
  expect(parse).toHaveBeenCalledTimes(calls);
  expect(request).toHaveBeenCalledTimes(6);
  parse.mockResolvedValueOnce(fallback(negative));
  expect(await d.describe(input)).toMatchObject({ model: "sonnet", is_real: false });
  expect(request).toHaveBeenCalledTimes(6);
});

it("probes Claude immediately if Sol fails during the brief timeout bypass", async () => {
  vi.useFakeTimers();
  const d = claudeDescriber("fake", "sonnet", "adaptive", backup);
  parse.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(fallback(negative));
  request.mockResolvedValueOnce(sol(positive)).mockResolvedValueOnce(new Response(null, { status: 503 }));
  const result = d.describe(input);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await result).toMatchObject({ model: "gpt-6.2-sol" });
  for (let n = 0; n < 2; n++) expect(await d.describe(input)).toMatchObject({ model: "sonnet", is_real: false });
  expect(parse).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenCalledTimes(2);
});

it.each([400, 401, 402, 403, 404, 409, 413])("keeps Claude HTTP %i terminal", async status => {
  parse.mockRejectedValue(Anthropic.APIError.generate(status, {}, "private", new Headers()));
  await expect(claudeDescriber("fake", "sonnet", "adaptive", backup).describe(input)).rejects.toMatchObject({ transient: false });
  expect(request).not.toHaveBeenCalled();
});

it.each([5500, 8000])("delivers once when Claude takes %i ms and Sol returns 401", async delay => {
  vi.useFakeTimers();
  const start = Date.now();
  const now = () => Date.now() / 1000;
  const cam = camera("porch", "Porch", { describe: true, notify: { labels: ["person"] } });
  const sent: number[] = [];
  const notifier = createNotifier({ now, log: () => {}, publicUrl: "https://example.invalid", cooldownSeconds: 0,
    channels: [async () => { sent.push(Date.now() - start); return 1; }] });
  const store = new VerdictStore(null);
  const v = createVerifier({ cameras: [cam], source: memorySource([moment({
    id: "slow", cameraId: cam.id, start: now(), end: null, eventIds: ["slow"],
  })]), store, maxPerHour: 3, waitSeconds: 0, now, onVerdict: notifier.onVerdict, log: () => {},
    describer: claudeDescriber("fake", "sonnet", "adaptive", backup) });
  parse.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(fallback(positive)), delay)));
  request.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(new Response(null, { status: 401 })), 200)));
  await vi.advanceTimersByTimeAsync(500);
  for (let pass = 0; pass < 3; pass++) {
    const tick = v.tick();
    await vi.advanceTimersByTimeAsync(50000);
    await tick;
  }
  expect(sent).toEqual([5700 + delay]);
  expect(store.get("slow")).toMatchObject({ status: "verified", attempts: 1, model: "sonnet" });
  expect(parse).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(1);
  expect(parse.mock.calls[0][1].signal.aborted).toBe(true);
});

it.each([
  [0, 5000, 8000], [1, 10000, 11000], [2, 15000, 16000], [3, 15000, 18000],
])("recovers slow task %i after Sol disconnects, keeping a negative answer", async (i, limit, delay) => {
  vi.useFakeTimers();
  const start = Date.now();
  parse.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(fallback(answers[i])), delay)));
  request.mockRejectedValue(new Error("offline"));
  const done = checks()[i]().then(answer => ({ answer, elapsed: Date.now() - start }));
  await vi.advanceTimersByTimeAsync(limit + delay);
  expect(await done).toEqual({ answer: { ...answers[i], model: "sonnet" }, elapsed: limit + delay });
  expect(parse).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(1);
});

it("gives Claude extra time after failed bypass and restores the normal deadline on the next check", async () => {
  vi.useFakeTimers();
  const d = claudeDescriber("fake", "sonnet", "adaptive", backup);
  parse.mockReturnValueOnce(new Promise(() => {}))
    .mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(fallback(negative)), 8000)));
  request.mockResolvedValueOnce(sol(positive)).mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(sol(positive));
  for (const [ms, model] of [[5000, "gpt-6.2-sol"], [8000, "sonnet"], [5000, "gpt-6.2-sol"]] as const) {
    const result = d.describe(input);
    await vi.advanceTimersByTimeAsync(ms);
    expect(await result).toMatchObject({ model });
  }
  expect(parse).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenCalledTimes(3);
});

it.each([[0, 33000], [1, 38000], [2, 50000], [3, 50000]])("bounds both hangs for task %i at %i ms", async (i, limit) => {
  vi.useFakeTimers();
  parse.mockReturnValue(new Promise(() => {}));
  request.mockReturnValue(new Promise(() => {}));
  const done = expect(checks()[i]()).rejects.toMatchObject({ transient: true, reason: "timeout" });
  await vi.advanceTimersByTimeAsync(limit - 1);
  expect(parse.mock.calls[1][1].signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await done;
  expect(parse.mock.calls[1][1].signal.aborted).toBe(true);
  expect(parse).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(1);
});

it("does not add a third Claude call when the quick retry hangs and Sol fails", async () => {
  vi.useFakeTimers();
  parse.mockRejectedValueOnce(Anthropic.APIError.generate(529, {}, "busy", new Headers()))
    .mockReturnValue(new Promise(() => {}));
  request.mockResolvedValue(new Response(null, { status: 503 }));
  const done = expect(checks()[0]()).rejects.toMatchObject({ transient: true, reason: "timeout" });
  await vi.advanceTimersByTimeAsync(5000);
  await done;
  expect(parse).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(1);
});

it("preserves a recovery Retry-After and never calls Sol twice", async () => {
  vi.useFakeTimers();
  parse.mockReturnValueOnce(new Promise(() => {})).mockRejectedValueOnce(throttled());
  request.mockRejectedValue(new Error("offline"));
  const done = expect(checks()[0]()).rejects.toMatchObject({ transient: true, retrySeconds: 20 });
  await vi.advanceTimersByTimeAsync(5000);
  await done;
  expect(parse).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(1);
});
