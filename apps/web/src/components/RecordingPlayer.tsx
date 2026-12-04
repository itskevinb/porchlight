import { useEffect, useRef, useState } from "react";
import { api, useCameras } from "../api";
import { PlayPause } from "./Icon";
import { PrivacyMask, useVideoSize } from "./PrivacyMask";
import { estimateFps, mediaTime, wallTime, type Run } from "../scrub";
import { hlsStep } from "../hlsRecovery";

// Plays Porchlight's own recording of a camera from wall-clock time `t` (epoch s). The server hands back an HLS VOD
// playlist around `t` (2 h either side) with the offset into it and a map of its unbroken stretches (`runs`). iPhone Safari plays
// HLS natively; everything else uses hls.js, loaded on demand. Seeks inside the loaded playlist move the playhead in place;
// `preview` (a time under the finger while the scrub strip is dragged) does the same, paused. No native controls:
// iOS throws its full overlay over the picture on every source change.

interface HlsLike {
  loadSource(url: string): void;
  attachMedia(v: HTMLVideoElement): void;
  destroy(): void;
  startLoad(): void;
  recoverMediaError(): void;
  on(event: string, cb: (event: string, data: { fatal: boolean; type: string; details?: string }) => void): void;
}

/** The playlist being played and where its unbroken stretches sit in wall-clock time. */
interface Loaded {
  url: string;
  runs: Run[];
}

/** Playlist seconds for `t` if the loaded playlist covers it (a seek there needs no reload), else null. */
const within = (l: Loaded | null, t: number): number | null => (l ? mediaTime(l.runs, t) : null);

/** The frame on screen, kept up while the next playlist loads instead of a black box. */
function still(v: HTMLVideoElement): string | null {
  if (!v.videoWidth || v.readyState < 2) return null;
  const c = document.createElement("canvas");
  const scale = Math.min(1, 960 / v.videoWidth);
  c.width = Math.round(v.videoWidth * scale);
  c.height = Math.round(v.videoHeight * scale);
  try {
    c.getContext("2d")?.drawImage(v, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.7);
  } catch {
    return null;
  }
}

export function moveTo(v: HTMLVideoElement, sec: number) {
  const fast = (v as HTMLVideoElement & { fastSeek?: (t: number) => void }).fastSeek;
  if (fast) fast.call(v, sec); // Safari: nearest keyframe, much quicker while scrubbing
  else v.currentTime = sec;
}

/** Frame rate of a playing video, from the media time of each frame shown (Safari 15.4+, Chrome); `onFps` once known
 * and on each change (15 is assumed until then). */
export function useFrameRate(video: HTMLVideoElement | null, onFps: (fps: number) => void) {
  const onFpsRef = useRef(onFps);
  onFpsRef.current = onFps;
  useEffect(() => {
    const v = video as (HTMLVideoElement & { requestVideoFrameCallback?: (cb: (now: number, meta: { mediaTime: number }) => void) => number; cancelVideoFrameCallback?: (h: number) => void }) | null;
    if (!v?.requestVideoFrameCallback) return;
    const times: number[] = [];
    let handle = 0;
    let told = 0;
    const tick = (_now: number, meta: { mediaTime: number }) => {
      if (!v.paused) times.push(meta.mediaTime);
      if (times.length > 40) times.shift();
      const fps = estimateFps(times);
      if (fps && fps !== told) {
        told = fps;
        onFpsRef.current(fps);
      }
      handle = v.requestVideoFrameCallback!(tick);
    };
    handle = v.requestVideoFrameCallback(tick);
    return () => v.cancelVideoFrameCallback?.(handle);
  }, [video]);
}

/** Step `n` frames (negative = back) from where the video is, paused. `fps` from onFps (15 until measured). */
export function stepFrames(v: HTMLVideoElement, n: number, fps: number | null) {
  v.pause();
  v.currentTime = Math.max(0, v.currentTime + n / (fps ?? 15));
}

export function RecordingPlayer({
  cameraId,
  t,
  preview = null,
  label,
  muted = false,
  controls = true,
  onTime,
  onVideo,
  onLoaded,
  onFps,
}: {
  cameraId: string;
  t: number;
  preview?: number | null;
  label: string;
  muted?: boolean; // the small tiles of the Together view
  controls?: boolean; // its own play button (the Together view has one for all)
  onTime?: (epoch: number) => void;
  onVideo?: (v: HTMLVideoElement | null) => void;
  onLoaded?: (runs: Run[] | null) => void; // the playlist's stretches (wall clock ↔ playlist seconds), for syncing
  onFps?: (fps: number) => void; // measured from the frames shown, once known
}) {
  const video = useRef<HTMLVideoElement>(null);
  // privacy zones drawn black over the recording (the segments themselves are not masked)
  const privacy = useCameras().find((c) => c.id === cameraId)?.privacy;
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  useEffect(() => setVideoEl(video.current), []);
  const [vw, vh] = useVideoSize(videoEl);
  const [state, setState] = useState<"loading" | "playing" | "none" | "error">("loading");
  const [paused, setPaused] = useState(false);
  const [waiting, setWaiting] = useState(false); // playing but out of data (after a seek on a slow link): show the spinner
  const [frame, setFrame] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const loadedRef = useRef<Loaded | null>(null);
  const loadedCamera = useRef(cameraId); // whose playlist loadedRef holds
  const pendingOffset = useRef(0);
  const onTimeRef = useRef(onTime);
  onTimeRef.current = onTime;
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  const onFpsRef = useRef(onFps);
  onFpsRef.current = onFps;

  useEffect(() => {
    onLoadedRef.current?.(loaded?.runs ?? null);
  }, [loaded]);

  useFrameRate(videoEl, (fps) => onFpsRef.current?.(fps));

  // A new time: inside the playlist already playing, move the playhead (no reload); otherwise load one around it.
  useEffect(() => {
    const v = video.current;
    if (loadedCamera.current !== cameraId) { // another camera: never seek the old one's video (WEB-28)
      loadedRef.current = null;
      loadedCamera.current = cameraId;
    }
    const at = within(loadedRef.current, t);
    if (v && at !== null) {
      v.currentTime = at;
      v.play().catch(() => {});
      return;
    }
    if (v) setFrame(still(v));
    setState("loading");
    let cancelled = false;
    api.vod(cameraId, t).then(
      (vod) => {
        if (cancelled) return;
        pendingOffset.current = vod.offset;
        const next = { url: vod.url, runs: vod.runs };
        loadedRef.current = next;
        setLoaded(next);
      },
      (e: Error) => !cancelled && setState(e.message === "Not found" ? "none" : "error"),
    );
    return () => {
      cancelled = true;
    };
  }, [cameraId, t]);

  // While the scrub strip is dragged: show the frame under the finger when it's in the loaded playlist.
  const previewing = useRef(false);
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    const at = preview === null ? null : within(loadedRef.current, preview);
    if (at !== null) {
      if (!previewing.current) v.pause();
      previewing.current = true;
      moveTo(v, at);
    } else if (preview === null && previewing.current) {
      previewing.current = false; // the release's seek (new `t`) resumes playback
    }
  }, [preview]);

  // Attach a playlist to the <video>.
  useEffect(() => {
    const v = video.current;
    if (!v || !loaded) return;
    let hls: HlsLike | null = null;
    let cancelled = false;
    const seek = () => {
      v.currentTime = pendingOffset.current;
      v.play().catch(() => {
        /* autoplay with sound blocked: the play button shows */
      });
    };
    v.addEventListener("loadedmetadata", seek, { once: true });
    (async () => {
      // Native HLS only where there's no MediaSource (iPhone Safari). Chrome 15x also claims native HLS, but its
      // demuxer failed on quick scrub seeks (DEMUXER_ERROR_COULD_NOT_PARSE); hls.js handles those fine.
      if (!("MediaSource" in window) && v.canPlayType("application/vnd.apple.mpegurl")) {
        v.src = loaded.url;
        return;
      }
      const { default: Hls } = await import("hls.js");
      if (cancelled) return;
      if (!Hls.isSupported()) return setState("error");
      const h = new Hls({ maxBufferLength: 30 }) as unknown as HlsLike;
      hls = h;
      const tried = new Set<string>();
      h.on(Hls.Events.ERROR, (_e, d) => {
        const step = hlsStep(d, tried);
        if (step === "reload") h.startLoad();
        else if (step === "recover") h.recoverMediaError();
        else if (step === "fail") {
          console.warn("recording playback:", d.type, d.details);
          loadedRef.current = null; // the next seek or scrub loads a fresh playlist instead of moving this broken one
          setState("error");
        }
      });
      h.loadSource(loaded.url);
      h.attachMedia(v);
    })();
    return () => {
      cancelled = true;
      v.removeEventListener("loadedmetadata", seek);
      hls?.destroy();
      v.removeAttribute("src");
      v.load();
    };
  }, [loaded]);

  useEffect(() => {
    onVideo?.(video.current);
    return () => onVideo?.(null);
  }, [onVideo]);

  function toggle() {
    const v = video.current;
    if (!v) return;
    if (v.paused) v.play().catch(() => {});
    else v.pause();
  }

  return (
    <div className="live live-contain" aria-label={label}>
      <video
        ref={video}
        playsInline
        muted={muted}
        onClick={controls ? toggle : undefined}
        onPlaying={() => {
          setState("playing");
          setFrame(null);
          setWaiting(false);
        }}
        onWaiting={() => setWaiting(true)}
        onCanPlay={() => setWaiting(false)}
        onPlay={() => setPaused(false)}
        onPause={() => setPaused(true)}
        // readyState 0: the old playlist was just dropped and currentTime reset to 0, which read as 2 h before the target (WEB-20)
        onTimeUpdate={(e) => loaded && e.currentTarget.readyState >= 1 && onTimeRef.current?.(wallTime(loaded.runs, e.currentTarget.currentTime))}
        onError={() => setState("error")}
      />
      {frame && state === "loading" && <img className="rec-still" src={frame} alt="" />}
      <PrivacyMask polygons={privacy} width={vw} height={vh} fit="contain" />
      {(state === "loading" || (waiting && !paused && state === "playing")) && (
        <div className="live-overlay">
          <span className="spinner" aria-label="Loading recording" />
        </div>
      )}
      {(state === "none" || state === "error") && (
        <div className="live-overlay live-error">
          <span>{state === "none" ? "Nothing recorded at that time" : "Can't play this recording"}</span>
        </div>
      )}
      {controls && state !== "none" && state !== "error" && (
        <button type="button" className="icon-button solid rec-play" aria-label={paused ? "Play" : "Pause"} onClick={toggle}>
          <PlayPause playing={!paused} />
        </button>
      )}
    </div>
  );
}
