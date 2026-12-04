import path from "node:path";
import { describe, expect, it } from "vitest";
import { expiryProblem } from "./expiry.js";
import { scanDir, scanSource, unexcused, type Allowed } from "./stream-scan.js";

// Streams from go2rtc (or any fetch body) reach a response only through pipeUpstream in src/passthrough.ts.
// Twice a raw stream hookup took the whole app down with an 'error' event nobody listened to:
//   2026-10-19 .pipe() of a go2rtc HLS segment cut off by its 15 s timeout (5c17490);
//   2026-11-14 pipeline() to a response the viewer had already closed left the source orphaned (f30652e).
// A new .pipe(), .pipeTo(), pipeline() or Readable.from()/fromWeb() anywhere under src/ fails here (stream-scan.ts
// reads the syntax tree). Each exception below covers one line, matched by file and its exact code: a second hookup in
// the same file needs its own review. Each names why, until when, and who said yes.
const ALLOWED: Allowed[] = [
  ...[`import { pipeline } from "node:stream/promises";`, "const src = Readable.fromWeb(upstream.body as never);", "await pipeline(src, res);"].map(
    (code) => ({ file: "passthrough.ts", code, why: "the one supported way: pipeUpstream", until: "never", approved: "owner (f30652e)" }),
  ),
  {
    file: "wsproxy.ts",
    code: "socket.pipe(up).pipe(socket);",
    why: "raw TCP socket <-> socket for the live-view WebSocket; both sockets have error + close listeners that destroy the other",
    until: "2027-05-18",
    approved: "owner 2026-11-18",
  },
  {
    file: "s3.ts",
    code: `if (file) createReadStream(file).on("error", (e) => req.destroy(e)).pipe(req);`,
    why: "local file -> S3 PUT request; the file stream's error destroys the request and the request's error rejects",
    until: "2027-05-18",
    approved: "owner 2026-11-18",
  },
];

const SRC = path.join(import.meta.dirname, "../src");

describe("stream pipes", () => {
  it("go through pipeUpstream (src/passthrough.ts), never a raw .pipe() / pipeline() / Readable.fromWeb()", () => {
    const { found, unused } = unexcused(scanDir(SRC), ALLOWED);
    const list = found.map((h) => `${h.file}:${h.line}: ${h.what}: ${h.code}`).join("\n");
    expect(found, `Use pipeUpstream from src/passthrough.ts to send a stream to a response. Raw hookups found:\n${list}`).toEqual([]);
    expect(unused.map((a) => `${a.file}: ${a.code}`), "exceptions no line uses any more: drop them").toEqual([]);
  });

  it("every exception says why, until when, and who approved it", () => {
    for (const e of ALLOWED) {
      expect(e.why.length, e.file).toBeGreaterThan(10);
      expect(e.approved.length, e.file).toBeGreaterThan(3);
      expect(expiryProblem(`${e.file}: ${e.code}`, e.until)).toBeNull();
    }
  });
});

describe("the stream scanner", () => {
  const hits = (code: string) => scanSource("x.ts", code).map((h) => h.line);

  it("finds the forms a line regex missed (TEST-3)", () => {
    const code = [
      `import { pipeline as pl } from "node:stream/promises";`, // 1 aliased import
      `pl(src, res);`, // 2 the alias call itself is fine: line 1 is the hit
      `Readable["from"](up.body);`, // 3 bracket access
      `src.pipe (res);`, // 4 space before the paren
      `/* c */ src.pipe(res);`, // 5 line starting with a comment
      `up.body.pipeTo(writable);`, // 6 web streams
      `src?.["pipe"](res);`, // 7 optional + computed
      "const { pipeline: p } = stream;", // 8 destructured
      "stream.Readable.fromWeb(b);", // 9
      "import * as s from 'node:stream'; s.pipeline(a, b);", // 10
      "const r = Readable[`from`](b);", // 11 template key
    ].join("\n");
    expect(hits(code)).toEqual([1, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it("ignores comments, strings and look-alikes", () => {
    const code = [
      "// src.pipe(res) and pipeline() are explained here",
      "/* Readable.fromWeb(x) */",
      `const msg = "never .pipe() a body";`,
      "const pipe = (a: number) => a; pipe(1);",
      "Array.from(xs); Buffer.from('a'); body.pipeThrough(t);",
    ].join("\n");
    expect(hits(code)).toEqual([]);
  });

  it("lets an exception cover only its own line", () => {
    const a: Allowed = { file: "x.ts", code: "a.pipe(b);", why: "reviewed", until: "never", approved: "test" };
    const found = scanSource("x.ts", "a.pipe(b);\nc.pipe(d);\na.pipe(b);");
    const r = unexcused(found, [a]);
    expect(r.found.map((h) => h.line)).toEqual([2, 3]);
    expect(unexcused([], [a]).unused).toEqual([a]);
  });
});
