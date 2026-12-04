import { afterEach, describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { pipeUpstream } from "../src/passthrough.js";

/** A go2rtc body that sends one chunk, then fails the way AbortSignal.timeout does. */
function timingOutBody(afterMs: number) {
  return new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array([1, 2, 3]));
      setTimeout(() => c.error(new DOMException("The operation was aborted due to timeout", "TimeoutError")), afterMs);
    },
  });
}

/** Stand-in for the Express response: a writable with the few methods pipeUpstream uses. */
function fakeRes() {
  const s = new PassThrough() as PassThrough & { status(n: number): unknown; setHeader(): void; code?: number };
  s.status = (n: number) => ((s.code = n), s);
  s.setHeader = () => {};
  s.resume();
  return s;
}

const caught: unknown[] = [];
const onUncaught = (e: unknown) => caught.push(e);

afterEach(() => {
  process.off("uncaughtException", onUncaught);
  caught.length = 0;
});

describe("go2rtc passthrough", () => {
  it("survives the upstream timing out after the viewer already left (the 2026-11 crash)", async () => {
    process.on("uncaughtException", onUncaught);
    const res = fakeRes();
    res.destroy(); // the phone closed the live view before go2rtc answered
    await pipeUpstream(res as never, new Response(timingOutBody(20)));
    await new Promise((r) => setTimeout(r, 80)); // let the timeout fire
    expect(caught).toEqual([]);
  });

  it("survives the upstream timing out mid-stream", async () => {
    process.on("uncaughtException", onUncaught);
    const res = fakeRes();
    await pipeUpstream(res as never, new Response(timingOutBody(20)));
    await new Promise((r) => setTimeout(r, 50));
    expect(caught).toEqual([]);
    expect(res.destroyed).toBe(true);
  });

  it("lets go of the body of a failed answer instead of leaving its socket open (HTTP-14)", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1])); }, cancel() { cancelled = true; } });
    const res = fakeRes();
    await pipeUpstream(res as never, new Response(body, { status: 500 }));
    expect(res.code).toBe(502);
    expect(cancelled).toBe(true);
  });

  it("streams a normal body and answers 502 / 404 for upstream failures", async () => {
    const ok = fakeRes();
    await pipeUpstream(ok as never, new Response("jpeg", { headers: { "content-type": "image/jpeg" } }));
    expect(ok.code).toBe(200);

    const missing = fakeRes();
    await pipeUpstream(missing as never, new Response(null, { status: 404 }));
    expect(missing.code).toBe(404);

    const broken = fakeRes();
    await pipeUpstream(broken as never, new Response(null, { status: 500 }));
    expect(broken.code).toBe(502);
  });
});
