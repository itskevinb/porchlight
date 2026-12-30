import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";

// Undici creates the request synchronously inside fetch. Follow only that object,
// never inspect headers, URLs or bodies, and leave absent milestones unknown.
// All offsets are monotonic milliseconds from attempt start. bodySent is local,
// not a receipt from the provider. Dispatch includes pool wait and any DNS/TCP/TLS.
export type Stages = {
  bytes?: number;
  prepared?: number;
  dispatch?: number;
  reused?: boolean;
  sent?: number;
  headers?: number;
  decoded?: number;
  validated?: number;
};
const requests = new WeakMap<object, () => number>();
const stages = new WeakMap<object, Stages>();
channel("undici:client:sendHeaders").subscribe((event) => {
  const { request, socket } = event as { request: object; socket: Socket };
  const timing = stages.get(request);
  if (timing) {
    timing.dispatch = requests.get(request)!();
    timing.reused = socket.bytesWritten > 0;
  }
});
channel("undici:request:bodySent").subscribe((event) => {
  const { request } = event as { request: object };
  const timing = stages.get(request);
  if (timing) timing.sent = requests.get(request)!();
});

export function timedFetch(url: string, init: RequestInit, timing: Stages, elapsed: () => number) {
  const create = channel("undici:request:create");
  const bind = (event: unknown) => {
    const { request } = event as { request: object };
    requests.set(request, elapsed);
    stages.set(request, timing);
  };
  create.subscribe(bind);
  try {
    return fetch(url, init);
  } finally {
    create.unsubscribe(bind);
  }
}
