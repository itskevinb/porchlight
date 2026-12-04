import net from "node:net";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/** Request headers that stay here: the session cookie, any Authorization, and Origin (go2rtc's own same-host check
 * accepts a socket with no Origin; the app has already checked who may watch). */
const DROPPED = new Set(["cookie", "authorization", "origin"]);
const MAX_HEAD = 16 * 1024;
const ANSWER_MS = 10_000;

/**
 * Pass a WebSocket upgrade (go2rtc's live-view socket) through to `target`. The request line and headers go on as
 * they came (Host rewritten, DROPPED left out). Nothing else is sent until go2rtc answers `101 Switching Protocols`:
 * only then are its answer, the client's early bytes (`head`) and both directions piped. Any other answer, an
 * oversized or slow one, ends both sockets with a fixed 502, because after a refused upgrade go2rtc keeps the
 * connection open and would read whatever came next as a fresh, unchecked API request (SEC-2). Checks (signed in,
 * allowed stream) happen before this is called.
 */
export function proxyUpgrade(target: URL, req: IncomingMessage, socket: Duplex, head: Buffer, path = req.url ?? "/") {
  let piping = false;
  const close = () => {
    up.destroy();
    socket.destroy();
  };
  const refuse = () => {
    if (piping) return close();
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    up.destroy();
  };
  const up = net.connect(Number(target.port || 80), target.hostname, () => {
    const lines = [`${req.method ?? "GET"} ${path} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      const lk = k.toLowerCase();
      if (DROPPED.has(lk)) continue;
      lines.push(`${k}: ${lk === "host" ? target.host : req.rawHeaders[i + 1]}`);
    }
    up.write(lines.join("\r\n") + "\r\n\r\n");
  });
  up.setNoDelay(true);
  const timer = setTimeout(refuse, ANSWER_MS);
  let answer = Buffer.alloc(0);
  const onAnswer = (d: Buffer) => {
    answer = Buffer.concat([answer, d]);
    const end = answer.indexOf("\r\n\r\n");
    if (end < 0) {
      if (answer.length > MAX_HEAD) refuse();
      return;
    }
    clearTimeout(timer);
    up.off("data", onAnswer);
    if (!/^HTTP\/1\.1 101 /.test(answer.subarray(0, answer.indexOf("\r\n")).toString("latin1"))) return refuse();
    piping = true;
    socket.write(answer);
    if (head.length) up.write(head);
    socket.pipe(up).pipe(socket);
  };
  up.on("data", onAnswer);
  up.on("error", close);
  socket.on("error", close);
  up.on("close", () => (clearTimeout(timer), socket.destroy()));
  socket.on("close", () => (clearTimeout(timer), up.destroy()));
}
