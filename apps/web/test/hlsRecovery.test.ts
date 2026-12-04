/// <reference types="node" />
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hlsStep } from "../src/hlsRecovery";

// WEB-3: a fatal hls.js error used to leave the recording player spinning forever.
describe("hlsStep", () => {
  it("leaves non-fatal errors to hls.js", () => {
    expect(hlsStep({ fatal: false, type: "networkError" }, new Set())).toBe("ignore");
  });

  it("reloads after a fatal network error once, then gives up", () => {
    const tried = new Set<string>();
    expect(hlsStep({ fatal: true, type: "networkError" }, tried)).toBe("reload");
    expect(hlsStep({ fatal: true, type: "networkError" }, tried)).toBe("fail");
  });

  it("recovers a fatal media error once, then gives up", () => {
    const tried = new Set<string>();
    expect(hlsStep({ fatal: true, type: "mediaError" }, tried)).toBe("recover");
    expect(hlsStep({ fatal: true, type: "networkError" }, tried)).toBe("reload"); // its own retry
    expect(hlsStep({ fatal: true, type: "mediaError" }, tried)).toBe("fail");
  });

  it("is what the recording player's hls.js error handler runs", () => {
    const src = readFileSync(join(__dirname, "../src/components/RecordingPlayer.tsx"), "utf8");
    expect(src).toMatch(/h\.on\(Hls\.Events\.ERROR,[^]*?hlsStep\(d, tried\)/);
  });

  it("fails at once on anything else fatal (mux, key, other)", () => {
    expect(hlsStep({ fatal: true, type: "muxError" }, new Set())).toBe("fail");
    expect(hlsStep({ fatal: true, type: "otherError" }, new Set())).toBe("fail");
  });
});
