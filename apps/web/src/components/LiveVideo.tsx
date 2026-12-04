import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";
import { PrivacyMask, useVideoSize, type Polygon } from "./PrivacyMask";

// Live view uses go2rtc's own player (VideoRTC), loaded from go2rtc through the Porchlight server's /go2rtc proxy,
// which exposes only the player files, the stream socket and go2rtc's HLS playlist/segments. Safari (it has
// ManagedMediaSource) gets WebRTC + HLS: go2rtc's MSE freezes at once on an iPhone (go2rtc's own test page on
// an iPhone, 2026-10-18: WebRTC great, HLS smooth, MSE frozen), and it also wedged the video element so the switch to WebRTC
// at home showed only a spinner. WebRTC wins wherever it connects (home), HLS plays away from home. Other browsers
// get MSE, which is smooth there. MJPEG is left out on purpose (go2rtc transcodes with ffmpeg per viewer).

interface PlayerElement extends HTMLElement {
  video: HTMLVideoElement;
  mode: string;
  media: string;
  src: string;
  disconnectTID: number;
  ondisconnect(): void;
}

let player: Promise<void> | null = null;

function loadPlayer(): Promise<void> {
  const url = "/go2rtc/video-rtc.js";
  player ??= import(/* @vite-ignore */ url).then(({ VideoRTC }) => {
    if (customElements.get("porchlight-live")) return;
    customElements.define(
      "porchlight-live",
      class extends VideoRTC {
        oninit() {
          super.oninit();
          this.video.controls = false;
          this.video.muted = true;
        }
      } as unknown as CustomElementConstructor,
    );
  });
  player.catch(() => (player = null)); // let the next mount retry
  return player;
}

const GIVE_UP_MS = 15_000;
const AWAY_MS = 3_000; // back after at least this long in the background: start the stream over
const STALL_MS = 10_000; // "playing" but the picture hasn't moved for this long: start it over

/** Counts returns to the app after a few seconds away. iOS suspends a backgrounded web app and drops its sockets; go2rtc's
 * player then never reconnects (its onconnect() bails while the dead WebRTC connection object is still there), leaving a
 * black tile that still counts as playing (10-18: every Now tile blank after going back to the app). */
function useReturns(): number {
  const [returns, setReturns] = useState(0);
  useEffect(() => {
    let hiddenAt = document.hidden ? Date.now() : 0;
    const onChange = () => {
      if (document.hidden) hiddenAt = Date.now();
      else if (hiddenAt) {
        if (Date.now() - hiddenAt >= AWAY_MS) setReturns((r) => r + 1);
        hiddenAt = 0;
      }
    };
    const onShow = (e: PageTransitionEvent) => e.persisted && setReturns((r) => r + 1); // back from the page cache
    document.addEventListener("visibilitychange", onChange);
    window.addEventListener("pageshow", onShow);
    return () => {
      document.removeEventListener("visibilitychange", onChange);
      window.removeEventListener("pageshow", onShow);
    };
  }, []);
  return returns;
}

export function LiveVideo({
  stream,
  label,
  media = "video",
  fit = "cover",
  onVideo,
  privacy,
}: {
  stream: string;
  label: string;
  media?: "video" | "video,audio";
  fit?: "cover" | "contain";
  onVideo?: (v: HTMLVideoElement | null) => void;
  privacy?: Polygon[]; // the camera's privacy zones, drawn black over the picture (the stream itself isn't masked)
}) {
  const host = useRef<HTMLDivElement>(null);
  const [vid, setVid] = useState<HTMLVideoElement | null>(null);
  const [vw, vh] = useVideoSize(vid);
  const [state, setState] = useState<"loading" | "playing" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  const returns = useReturns();
  const onVideoRef = useRef(onVideo);
  onVideoRef.current = onVideo;

  useEffect(() => {
    let el: PlayerElement | null = null;
    let cancelled = false;
    setState("loading");
    const timer = setTimeout(() => setState((s) => (s === "playing" ? s : "error")), GIVE_UP_MS);
    // A stream that dies while on screen (network change, go2rtc restart) freezes the last frame: start it over. Frames
    // shown are counted (a live stream's currentTime runs on with no new frames); where that isn't available, currentTime.
    let frames = 0;
    let last = -1;
    let stillSince = Date.now();
    const watchdog = setInterval(() => {
      const v = el?.video;
      if (!v || document.hidden || v.paused) return void (stillSince = Date.now());
      const now = typeof (v as { requestVideoFrameCallback?: unknown }).requestVideoFrameCallback === "function" ? frames : v.currentTime;
      if (now !== last) {
        last = now;
        stillSince = Date.now();
      } else if (Date.now() - stillSince >= STALL_MS) setAttempt((a) => a + 1);
    }, 2_000);

    loadPlayer().then(
      () => {
        if (cancelled || !host.current) return;
        el = document.createElement("porchlight-live") as PlayerElement;
        el.mode = "ManagedMediaSource" in window || !("MediaSource" in window) ? "webrtc,hls" : "mse";
        el.media = media;
        host.current.appendChild(el); // creates el.video
        setVid(el.video);
        const v = el.video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };
        const count = () => {
          frames++;
          if (!cancelled) v.requestVideoFrameCallback?.(count);
        };
        v.requestVideoFrameCallback?.(count);
        el.video.addEventListener("playing", () => {
          clearTimeout(timer);
          setState("playing");
          onVideoRef.current?.(el!.video);
        });
        el.src = `/go2rtc/api/ws?src=${encodeURIComponent(stream)}`;
      },
      () => !cancelled && setState("error"),
    );

    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearInterval(watchdog);
      onVideoRef.current?.(null);
      setVid(null);
      if (el) {
        // Close the stream now rather than after VideoRTC's 5 s grace period: this element is gone for good.
        el.remove();
        clearTimeout(el.disconnectTID);
        el.disconnectTID = 0;
        el.ondisconnect();
      }
    };
  }, [stream, media, attempt, returns]);

  return (
    <div className={`live live-${fit}`} ref={host} aria-label={label} role="img">
      <PrivacyMask polygons={privacy} width={vw} height={vh} fit={fit} />
      {state === "loading" && <div className="live-overlay"><span className="spinner" aria-label="Connecting" /></div>}
      {state === "error" && (
        <div className="live-overlay live-error">
          <span>Can't reach this camera</span>
          <button
            type="button"
            className="chip-button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setAttempt((a) => a + 1);
            }}
          >
            <Icon name="retry" size={16} /> Try again
          </button>
        </div>
      )}
    </div>
  );
}
