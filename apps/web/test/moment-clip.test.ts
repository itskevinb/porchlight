/// <reference types="node" />
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { clipKey } from "../src/format";

// WEB-4: the Moment page (where a push lands, often while the moment is still happening) kept "Clip ready when it
// ends" forever once the ongoing clip failed, and any play() rejection removed a good player.
describe("Moment page clip failure", () => {
  it("a failure while the moment was ongoing doesn't apply once it ends", () => {
    const failed = clipKey({ id: "m1", end: null });
    expect(clipKey({ id: "m1", end: null })).toBe(failed);
    expect(clipKey({ id: "m1", end: 1_764_000_000 })).not.toBe(failed);
  });

  it("only the video's error event marks the clip failed, never a play() rejection", () => {
    const src = readFileSync(join(__dirname, "../src/pages/Moment.tsx"), "utf8");
    expect(src).toContain("const clipFailed = failedClip === clipKey(m)");
    expect(src).toContain("onError={() => setFailedClip(clipKey(m))}");
    expect(src.match(/setFailedClip\(/g)).toHaveLength(1);
  });
});
