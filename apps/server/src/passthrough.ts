import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** The bit of an Express response this needs (kept small so the test can hand in a plain http response). */
type Sink = NodeJS.WritableStream & {
  destroyed: boolean;
  status(code: number): Sink;
  setHeader(name: string, value: string): unknown;
  end(): unknown;
  destroy(): unknown;
};

/**
 * Streams a go2rtc response (HLS segment, frame, clip) to the browser.
 *
 * pipeline, never .pipe(): go2rtc cutting a body off (a 15 s timeout on an HLS segment, a restart) must only end
 * this response. With .pipe() the stream's error had no listener and took the whole app down (2026-10-19).
 *
 * The source also keeps its own error listener and is destroyed whenever the pipeline fails. When the viewer is
 * already gone, pipeline() refuses at once ("Cannot pipe to a closed or destroyed stream") and leaves the source
 * open; the fetch's AbortSignal.timeout then errored that orphaned stream ~15 s later with nobody listening, and
 * the app crashed (14 restarts in the week to 2026-11-14).
 */
export async function pipeUpstream(res: Sink, upstream: globalThis.Response, cache = "private, max-age=60"): Promise<void> {
  if (!upstream.ok || !upstream.body) {
    // An unread body holds its socket until GC or the timeout: polled tiles of a dead stream piled them up (HTTP-14)
    await upstream.body?.cancel().catch(() => {});
    res.status(upstream.status === 404 ? 404 : 502).end();
    return;
  }
  const src = Readable.fromWeb(upstream.body as never);
  src.on("error", () => {}); // anything after the response is finished or gone is expected; the catch below reports the rest
  if (res.destroyed) {
    src.destroy();
    return;
  }
  res.status(200);
  for (const h of ["content-type", "content-length"]) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  res.setHeader("cache-control", cache);
  try {
    await pipeline(src, res);
  } catch (err) {
    src.destroy();
    if (!res.destroyed) res.destroy();
    const name = err instanceof Error ? err.name : "";
    const code = (err as NodeJS.ErrnoException)?.code;
    if (name !== "AbortError" && name !== "TimeoutError" && code !== "ERR_STREAM_PREMATURE_CLOSE" && code !== "ERR_STREAM_DESTROYED")
      console.error(`go2rtc passthrough cut off: ${err instanceof Error ? err.message : err}`);
  }
}
