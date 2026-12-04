/// <reference types="node" />
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stepFrames } from "../src/components/RecordingPlayer";
import { burnStill, frameStill, grabFrame, isAppleTouch, momentStill, saveStill, snapTap, stillName, type CanvasLike } from "../src/snapshot";

// Snapshot (the frame on screen, full size, privacy zones burnt in) and frame stepping on the Moment page.

function fakeCanvas() {
  const ops: string[] = [];
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 0,
    lineJoin: "miter" as CanvasLineJoin,
    drawImage: (_v: unknown, x: number, y: number, w: number, h: number) => ops.push(`draw ${x},${y} ${w}x${h}`),
    beginPath: () => ops.push("begin"),
    moveTo: (x: number, y: number) => ops.push(`move ${x},${y}`),
    lineTo: (x: number, y: number) => ops.push(`line ${x},${y}`),
    closePath: () => ops.push("close"),
    fill: () => ops.push(`fill ${ctx.fillStyle}`),
    stroke: () => ops.push(`stroke ${ctx.strokeStyle}`),
  };
  let type = "";
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ctx,
    toBlob: (cb: (b: Blob | null) => void, t: string) => {
      type = t;
      cb(new Blob(["jpeg"], { type: t }));
    },
  };
  return { canvas: canvas as unknown as CanvasLike, ops, type: () => type, ctx };
}

const video = (w: number, h: number, readyState = 4) => ({ videoWidth: w, videoHeight: h, readyState });
const WINDOW: [number, number][] = [[0.5, 0.25], [1, 0.25], [1, 0.5]];

describe("grabFrame", () => {
  it("draws the frame at the video's own resolution (4K stays 4K) as a JPEG", async () => {
    const f = fakeCanvas();
    const blob = await grabFrame(video(3840, 2160), undefined, f.canvas);
    expect([f.canvas.width, f.canvas.height]).toEqual([3840, 2160]);
    expect(f.ops).toEqual(["draw 0,0 3840x2160"]);
    expect(f.type()).toBe("image/jpeg");
    expect(blob.type).toBe("image/jpeg");
  });

  it("burns every privacy zone in black, in the frame's pixels (live and recordings are only an overlay)", async () => {
    const f = fakeCanvas();
    await grabFrame(video(1920, 1080), [WINDOW, [[0, 0], [0.1, 0]] /* < 3 points: dropped */], f.canvas);
    expect(f.ops).toEqual(["draw 0,0 1920x1080", "begin", "move 960,270", "line 1920,270", "line 1920,540", "close", "fill #000", "stroke #000"]);
    expect(f.ctx.lineWidth).toBeGreaterThanOrEqual(2);
  });

  it("refuses before there's a picture (nothing drawn, so never a blank file)", async () => {
    const f = fakeCanvas();
    await expect(grabFrame(video(0, 0), undefined, f.canvas)).rejects.toThrow("no picture yet");
    await expect(grabFrame(video(1920, 1080, 1), undefined, f.canvas)).rejects.toThrow("no picture yet");
    expect(f.ops).toEqual([]);
  });
});

describe("stillName", () => {
  it("names the camera and the frame's second", () => {
    const t = new Date(2026, 10, 30, 21, 30, 5).getTime() / 1000;
    expect(stillName("front_porch", t)).toBe("front_porch-2026-11-30-213005.jpg");
  });
});

describe("saveStill", () => {
  const file = new File(["x"], "a.jpg", { type: "image/jpeg" });
  const to = (appleTouch: boolean, share?: () => Promise<void>, canShare = true) => {
    const download = vi.fn();
    return { appleTouch, share, canShare: () => canShare, download };
  };

  it("iPhone: the share sheet with the picture (Save Image puts it in Photos)", async () => {
    const share = vi.fn(async () => {});
    const t = to(true, share);
    expect(await saveStill(file, t)).toBe("shared");
    expect(share).toHaveBeenCalledWith({ files: [file] });
    expect(t.download).not.toHaveBeenCalled();
  });

  it("a dismissed sheet is not a failure; a refused one (tap too long ago) goes back to the caller", async () => {
    const abort = Object.assign(new Error("x"), { name: "AbortError" });
    expect(await saveStill(file, to(true, async () => Promise.reject(abort)))).toBe("dismissed");
    const late = Object.assign(new Error("x"), { name: "NotAllowedError" });
    await expect(saveStill(file, to(true, async () => Promise.reject(late)))).rejects.toThrow(late);
  });

  it("everywhere else a download, even where the browser could share", async () => {
    const share = vi.fn(async () => {});
    const desktop = to(false, share);
    expect(await saveStill(file, desktop)).toBe("downloaded");
    expect(desktop.download).toHaveBeenCalledWith(file);
    expect(share).not.toHaveBeenCalled();
    const oldIphone = to(true, share, false);
    expect(await saveStill(file, oldIphone)).toBe("downloaded");
  });

  it("knows an iPhone and an iPad (which says Mac, with touch)", () => {
    expect(isAppleTouch({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X)", maxTouchPoints: 5 })).toBe(true);
    expect(isAppleTouch({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 5 })).toBe(true);
    expect(isAppleTouch({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 0 })).toBe(false);
    expect(isAppleTouch({ userAgent: "Mozilla/5.0 (Linux; Android 16; Pixel 10)", maxTouchPoints: 5 })).toBe(false);
  });
});

describe("stepFrames", () => {
  it("pauses and moves one frame at the measured rate, never before the start", () => {
    const v = { currentTime: 2, pause: vi.fn() } as unknown as HTMLVideoElement;
    stepFrames(v, 1, 25);
    expect(v.pause).toHaveBeenCalled();
    expect(v.currentTime).toBeCloseTo(2.04);
    stepFrames(v, -2, 25);
    expect(v.currentTime).toBeCloseTo(1.96);
    stepFrames(v, -1, null); // 15 fps until measured
    expect(v.currentTime).toBeCloseTo(1.96 - 1 / 15);
    v.currentTime = 0.01;
    stepFrames(v, -1, 25);
    expect(v.currentTime).toBe(0);
  });
});

describe("the Moment page's snapshot (momentStill)", () => {
  const T0 = new Date(2026, 10, 30, 21, 0, 0).getTime() / 1000;
  const snapshotJpg = new Blob(["server jpeg"], { type: "image/jpeg" });
  const base = (over: Partial<Parameters<typeof momentStill>[0]>) => {
    const f = fakeCanvas();
    const fetchSnapshot = vi.fn(async () => snapshotJpg);
    const decode = vi.fn(async () => ({ source: "decoded" as unknown as CanvasImageSource, width: 1920, height: 1080 }));
    const input = {
      cameraId: "front_porch",
      momentStart: T0 + 3,
      clipStart: T0,
      privacy: [WINDOW],
      video: { videoWidth: 1920, videoHeight: 1080, readyState: 4, currentTime: 2 },
      started: false,
      fetchSnapshot,
      decode,
      canvas: f.canvas,
      ...over,
    };
    return { input, f, fetchSnapshot, decode };
  };

  it("before the clip has played, saves the snapshot that's on screen (not clip frame 0), named for the moment", async () => {
    const { input, f, fetchSnapshot, decode } = base({});
    const file = await momentStill(input);
    expect(fetchSnapshot).toHaveBeenCalledOnce();
    expect(decode).toHaveBeenCalledWith(snapshotJpg);
    expect(f.ops[0]).toBe("draw 0,0 1920x1080");
    expect(file.name).toBe(stillName("front_porch", T0 + 3));
  });

  it("before play on Safari (preload=metadata, readyState 1) still saves the snapshot instead of failing", async () => {
    const { input, fetchSnapshot } = base({ video: { videoWidth: 0, videoHeight: 0, readyState: 1, currentTime: 0 } });
    await expect(momentStill(input)).resolves.toBeInstanceOf(File);
    expect(fetchSnapshot).toHaveBeenCalledOnce();
  });

  it("burns the zones into the server snapshot too (written before the zone was drawn = unmasked on disk)", async () => {
    const { input, f } = base({});
    await momentStill(input);
    expect(f.ops).toEqual(["draw 0,0 1920x1080", "begin", "move 960,270", "line 1920,270", "line 1920,540", "close", "fill #000", "stroke #000"]);
  });

  it("with no clip (failed or still happening) it's the masked snapshot", async () => {
    const { input, f, fetchSnapshot } = base({ video: null, started: true });
    await momentStill(input);
    expect(fetchSnapshot).toHaveBeenCalledOnce();
    expect(f.ops).toContain("fill #000");
  });

  it("once played or stepped, the clip's frame on screen, named for its wall-clock second, masked", async () => {
    const { input, f, fetchSnapshot } = base({ started: true });
    const file = await momentStill(input);
    expect(fetchSnapshot).not.toHaveBeenCalled();
    expect(f.ops).toContain("fill #000");
    expect(file.name).toBe(stillName("front_porch", T0 + 2));
  });

  it("mid-seek (started, frame not decoded yet) refuses rather than save the poster", async () => {
    const { input, fetchSnapshot } = base({ started: true, video: { videoWidth: 1920, videoHeight: 1080, readyState: 1, currentTime: 2 } });
    await expect(momentStill(input)).rejects.toThrow("no picture yet");
    expect(fetchSnapshot).not.toHaveBeenCalled();
  });
});

describe("live and recordings (frameStill)", () => {
  it("names the file for the frame's second and burns the zones", async () => {
    const f = fakeCanvas();
    const at = new Date(2026, 10, 30, 21, 0, 9).getTime() / 1000;
    const file = await frameStill(video(704, 480), [WINDOW], "back_yard", at, f.canvas);
    expect(file.name).toBe("back_yard-2026-11-30-210009.jpg");
    expect(file.type).toBe("image/jpeg");
    expect(f.ops).toContain("fill #000");
  });

  it("burnStill refuses a picture with no size", async () => {
    await expect(burnStill("x" as unknown as CanvasImageSource, 0, 0, undefined, fakeCanvas().canvas)).rejects.toThrow("no picture yet");
  });

  it("the camera page never hands out go2rtc's frame.jpeg (live, unmasked)", () => {
    expect(readFileSync(join(__dirname, "../src/components/Viewer.tsx"), "utf8")).not.toContain("media.frame(");
  });
});

describe("the Snapshot button's tap (snapTap)", () => {
  const pic = new File(["x"], "a.jpg");
  const late = () => Object.assign(new Error("late"), { name: "NotAllowedError" });

  it("grabs and saves", async () => {
    const save = vi.fn(async () => "shared");
    expect(await snapTap(null, async () => pic, save)).toEqual({ state: "idle", held: null });
    expect(save).toHaveBeenCalledWith(pic);
  });

  it("iOS refused the sheet (tap too long ago): holds the picture, and the next tap shares it without grabbing again", async () => {
    const r = await snapTap(null, async () => pic, async () => Promise.reject(late()));
    expect(r).toEqual({ state: "again", held: pic });
    const grab = vi.fn(async () => pic);
    const save = vi.fn(async () => "shared");
    expect(await snapTap(r.held, grab, save)).toEqual({ state: "idle", held: null });
    expect(grab).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledWith(pic);
  });

  it("no picture to grab: failed, nothing held", async () => {
    expect(await snapTap(null, async () => Promise.reject(new Error("no picture yet")))).toEqual({ state: "failed", held: null });
  });
});
