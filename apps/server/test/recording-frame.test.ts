import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { frameAt, recordingFrame, setClipMasks } from "../src/clips.js";

// The Docker build stage runs unit tests before ffmpeg is installed. Exercise real MPEG-TS
// seeking wherever it is present, using only the built-in MPEG-2 encoder and generated video.
describe.skipIf(spawnSync("ffmpeg", ["-version"]).error?.code === "ENOENT")("recording frame extraction", () => {
  let root: string;
  const start = Date.UTC(2026, 11, 30, 19) / 1000;
  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "porchlight-frame-"));
    const hour = path.join(root, "2026-12-30", "19");
    mkdirSync(hour, { recursive: true });
    // A keyframe every two seconds. The last frame is at 9.80 s, while the filenames imply 10 s.
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=25",
      "-frames:v", "246", "-c:v", "mpeg2video", "-threads", "1", "-g", "50", "-sc_threshold", "1000000000",
      "-f", "mpegts", path.join(hour, "00-00.ts")]);
    writeFileSync(path.join(hour, "00-10.ts"), "corrupt");
  });
  afterAll(() => {
    setClipMasks(() => []);
    rmSync(root, { recursive: true, force: true });
  });

  it("cuts an early control and a distinct frame within the final GOP", async () => {
    const early = await frameAt(root, start + 1);
    const late = await frameAt(root, start + 8.169);
    expect(early?.readUInt16BE()).toBe(0xffd8);
    expect(late?.readUInt16BE()).toBe(0xffd8);
    expect(late).not.toEqual(early);
  });

  it("backs up just 250 ms at EOF, retaining the mask on both attempts", async () => {
    const plain = await frameAt(root, start + 9.75);
    expect(plain?.readUInt16BE()).toBe(0xffd8);
    expect(await frameAt(root, start + 9.999)).toEqual(plain);
    setClipMasks(() => [[[0, 0], [1, 0], [1, 1], [0, 1]]]);
    try {
      const masked = await frameAt(root, start + 9.999);
      expect(masked?.readUInt16BE()).toBe(0xffd8);
      expect(masked).not.toEqual(plain);
      expect(masked).toEqual(await frameAt(root, start + 9.75));
    } finally {
      setClipMasks(() => []);
    }
  });

  it("distinguishes corrupt input from a missing segment without borrowing a neighbour", async () => {
    expect(await recordingFrame(root, start + 10, "porch")).toBeNull();
    expect(await recordingFrame(root, start + 20, "porch")).toBe("missing");
  });
});
