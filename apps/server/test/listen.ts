import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

type Listener = { listen(port: number, host: string, cb: () => void): Server };

/**
 * Start a test server on 127.0.0.1 and wait until it is listening. Never `listen(0)` alone: that binds the wildcard
 * address, and macOS can hand out a port another process already holds on 127.0.0.1, so the test's fetch to
 * 127.0.0.1 reaches the wrong server (TEST-1 in docs/review-2026-11.md). `test/listen-local.test.ts` enforces this.
 */
export function listenLocal(app: Listener): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
    server.once("error", reject);
  });
}

/**
 * listenLocal for address rules loopback can't show: each request's socket reports `from()` as its address (a LAN
 * phone, an internet visitor, Docker's gateway), as if it had connected from there. Undefined: the real one.
 */
export function listenFrom(app: (req: IncomingMessage, res: ServerResponse) => void, from: () => string | undefined): Promise<Server> {
  return listenLocal(
    createServer((req, res) => {
      const f = from();
      if (f) Object.defineProperty(req.socket, "remoteAddress", { value: f, configurable: true });
      app(req, res);
    }),
  );
}
