import type { Polygon } from "./components/PrivacyMask";

// Snapshot: the frame on screen as a JPEG at the video's own resolution (live view, recordings and the Moment page
// clip), grabbed from the <video> on a canvas. No server work: it's the picture the browser already has, the exact
// frame shown (paused or stepped to). Privacy zones are burnt in, since live video and recordings are only covered by
// an overlay (moment clips arrive masked already; black over black changes nothing). The live view's old snapshot was
// go2rtc's frame.jpeg, which isn't masked, so it was hidden on those cameras; this one isn't.
// iPhone Safari: a download only reaches Files, so the share sheet opens with the picture ("Save Image" puts it in
// Photos), like Save clip. Everywhere else it's a plain download.

/** `porch-2026-11-30-213015.jpg`: the camera and the frame's wall-clock time (this device's zone). */
export function stillName(cameraId: string, epoch: number): string {
  const d = new Date(epoch * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${cameraId}-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.jpg`;
}

/** What drawing a frame needs from a canvas (a real one in the browser, a fake in the tests). */
export interface CanvasLike {
  width: number;
  height: number;
  getContext(kind: "2d"): Pick<CanvasRenderingContext2D, "drawImage" | "beginPath" | "moveTo" | "lineTo" | "closePath" | "fill" | "stroke" | "fillStyle" | "strokeStyle" | "lineWidth" | "lineJoin"> | null;
  toBlob(cb: (b: Blob | null) => void, type: string, quality: number): void;
}

/** Draw `source` at `w` × `h` and fill each privacy polygon (fractions of the picture) black: a JPEG. */
export function burnStill(source: CanvasImageSource, w: number, h: number, privacy: Polygon[] | undefined, canvas: CanvasLike = document.createElement("canvas")): Promise<Blob> {
  if (!w || !h) return Promise.reject(new Error("no picture yet"));
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.reject(new Error("no canvas"));
  ctx.drawImage(source, 0, 0, w, h);
  if (privacy?.length) {
    ctx.fillStyle = "#000";
    ctx.strokeStyle = "#000";
    ctx.lineWidth = Math.max(2, Math.round(w / 400)); // as the overlay: no sliver at the edge
    ctx.lineJoin = "round";
    for (const poly of privacy) {
      if (poly.length < 3) continue;
      ctx.beginPath();
      poly.forEach(([x, y], i) => (i ? ctx.lineTo(x * w, y * h) : ctx.moveTo(x * w, y * h)));
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
  }
  return new Promise((ok, fail) => canvas.toBlob((b) => (b ? ok(b) : fail(new Error("couldn't encode"))), "image/jpeg", 0.92));
}

/** The video's frame at full resolution with the privacy zones filled black. Rejects with no frame to grab yet. */
export function grabFrame(
  video: Pick<HTMLVideoElement, "videoWidth" | "videoHeight" | "readyState">,
  privacy: Polygon[] | undefined,
  canvas?: CanvasLike,
): Promise<Blob> {
  if (!video.videoWidth || !video.videoHeight || video.readyState < 2) return Promise.reject(new Error("no picture yet"));
  return burnStill(video as unknown as CanvasImageSource, video.videoWidth, video.videoHeight, privacy, canvas);
}

/** The frame on screen as a named file: the camera and the frame's wall-clock second `at`. */
export async function frameStill(video: Parameters<typeof grabFrame>[0], privacy: Polygon[] | undefined, cameraId: string, at: number, canvas?: CanvasLike): Promise<File> {
  return new File([await grabFrame(video, privacy, canvas)], stillName(cameraId, at), { type: "image/jpeg" });
}

/** A decoded picture to draw (createImageBitmap in the browser, a stand-in in the tests). */
export interface Decoded {
  source: CanvasImageSource;
  width: number;
  height: number;
}

const decodeBlob = async (b: Blob): Promise<Decoded> => {
  const bmp = await createImageBitmap(b);
  return { source: bmp, width: bmp.width, height: bmp.height };
};

/** What the Moment page needs to save the picture it shows. */
export interface MomentStillInput {
  cameraId: string;
  momentStart: number; // epoch s
  clipStart: number; // epoch s of the clip's second 0
  privacy: Polygon[] | undefined;
  video: (Pick<HTMLVideoElement, "videoWidth" | "videoHeight" | "readyState" | "currentTime">) | null;
  /** The clip has played, been stepped or scrubbed: its frame replaced the poster on screen. */
  started: boolean;
  fetchSnapshot: () => Promise<Blob>; // the moment's snapshot.jpg
  decode?: (b: Blob) => Promise<Decoded>;
  canvas?: CanvasLike;
}

/** The Moment page's snapshot: the clip's frame once it has replaced the poster (named for its wall-clock second);
 * before that, or with no clip, the moment's own snapshot, which is what's on screen (named for the moment's start).
 * The zones are burnt into both: the server masks snapshot.jpg only when it's written, so a picture from before a zone
 * was drawn or moved (kept 14 days) comes unmasked. */
export async function momentStill(i: MomentStillInput): Promise<File> {
  const v = i.video;
  if (v && i.started) {
    // the clip's frame is on screen; mid-seek (not decoded yet) refuses rather than save the poster instead
    return frameStill(v, i.privacy, i.cameraId, i.clipStart + v.currentTime, i.canvas);
  }
  const pic = await (i.decode ?? decodeBlob)(await i.fetchSnapshot());
  return new File([await burnStill(pic.source, pic.width, pic.height, i.privacy, i.canvas)], stillName(i.cameraId, i.momentStart), { type: "image/jpeg" });
}

/** iPhone or iPad (iPadOS says Mac, with touch). */
export function isAppleTouch(nav: Pick<Navigator, "userAgent" | "maxTouchPoints"> = navigator): boolean {
  return /iPhone|iPad|iPod/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1);
}

export interface SaveTo {
  appleTouch: boolean;
  canShare?: (data: ShareData) => boolean;
  share?: (data: ShareData) => Promise<void>;
  download: (file: File) => void;
}

const browser = (): SaveTo => ({
  appleTouch: isAppleTouch(),
  canShare: navigator.canShare?.bind(navigator),
  share: navigator.share?.bind(navigator),
  download: (file) => {
    const url = URL.createObjectURL(file);
    Object.assign(document.createElement("a"), { href: url, download: file.name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  },
});

/** Hand the picture over: the share sheet on an iPhone or iPad that can share files, a download otherwise.
 * "shared" / "downloaded"; a dismissed sheet resolves "dismissed". A sheet refused because the tap was too long ago
 * rejects with NotAllowedError (the caller offers "Tap to save" and calls again with the same file). */
export async function saveStill(file: File, to: SaveTo = browser()): Promise<"shared" | "downloaded" | "dismissed"> {
  if (to.appleTouch && to.share && to.canShare?.({ files: [file] })) {
    try {
      await to.share({ files: [file] });
      return "shared";
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return "dismissed";
      throw err;
    }
  }
  to.download(file);
  return "downloaded";
}

/** One tap of a Snapshot button: grab (or reuse the picture held from a refused tap) and save. "again" holds the
 * picture when iOS refused the share sheet because the tap was too long ago; the next tap shares it at once. */
export async function snapTap(
  held: File | null,
  grab: () => Promise<File>,
  save: (f: File) => Promise<unknown> = saveStill,
): Promise<{ state: "idle" | "again" | "failed"; held: File | null }> {
  let file = held;
  try {
    file ??= await grab();
    await save(file);
    return { state: "idle", held: null };
  } catch (err) {
    if (err instanceof Error && err.name === "NotAllowedError" && file) return { state: "again", held: file };
    return { state: "failed", held: null };
  }
}
