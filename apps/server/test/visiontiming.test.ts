import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { timedFetch, type Stages } from "../src/visiontiming.js";
import { listenLocal } from "./listen.js";

it("measures dispatch and local write on fresh and reused connections without retaining request data", async () => {
  const server = await listenLocal(createServer((req, res) => {
    req.resume();
    req.on("end", () => res.end("ok"));
  }));
  try {
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const samples: Stages[] = [];
    for (let i = 0; i < 3; ++i) {
      const sample: Stages = {};
      let order = 0;
      const res = await timedFetch(url, { method: "POST", body: "private" }, sample, () => ++order);
      await res.text();
      expect(sample).toEqual({ dispatch: 1, sent: 2, reused: expect.any(Boolean) });
      samples.push(sample);
    }
    expect(samples[0].reused).toBe(false);
    expect(samples.some(s => s.reused)).toBe(true);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
