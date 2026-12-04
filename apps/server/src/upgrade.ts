import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { User } from "./auth.js";
import { proxyUpgrade } from "./wsproxy.js";

/**
 * The live-view WebSocket upgrade (go2rtc MSE/WebRTC signalling). Express never sees an upgrade, so the session and
 * the stream are checked here. Runs outside any Express handler: anything it throws would end the whole process
 * (HTTP-1: one bad cookie escape from the internet did), so every throw answers 400 and closes the socket.
 */
export function createUpgradeHandler(o: {
  /** null when the app has no auth (dev). Otherwise the session for the request's cookie, or null. */
  session: ((req: IncomingMessage) => { user: User } | null) | null;
  canWatch: (user: User | undefined, src: string | null) => boolean;
  /** Was the socket opened by one of our own pages (origin.ts)? Others are refused before anything else (HTTP-3). */
  originOk: (req: IncomingMessage) => boolean;
  go2rtcUrl: string;
  proxy?: typeof proxyUpgrade;
  /** A live view that passed every check (the audit log). A throw here never stops the live view. */
  onWatch?: (req: IncomingMessage, user: User | undefined, src: string) => void;
}) {
  const proxy = o.proxy ?? proxyUpgrade;
  return (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy()); // a reset client must not raise an unhandled error either
    try {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname !== "/go2rtc/api/ws") return void socket.destroy();
      if (!o.originOk(req)) return void socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      const session = o.session ? o.session(req) : null;
      if (o.session && !session) return void socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      const src = url.searchParams.get("src");
      if (!o.canWatch(session?.user, src)) return void socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      try {
        o.onWatch?.(req, session?.user, src!);
      } catch {
        // the audit never stops a live view
      }
      // only the stream that was checked: go2rtc's own extra parameters never come from the browser (public review 2.5)
      proxy(new URL(o.go2rtcUrl), req, socket, head, `/api/ws?src=${encodeURIComponent(src!)}`);
    } catch {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    }
  };
}
