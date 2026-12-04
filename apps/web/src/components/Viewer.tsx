import { useEffect, useRef, useState } from "react";
import type { Camera } from "../api";
import { clockSec } from "../format";
import { frameStill } from "../snapshot";
import { Icon } from "./Icon";
import { LiveVideo } from "./LiveVideo";
import { RecordingPlayer, stepFrames } from "./RecordingPlayer";
import { Scrubber } from "./Scrubber";
import { SnapshotButton } from "./SnapshotButton";

// One camera's player with its scrub strip and rewind buttons (Camera page and Playback tab).
// `playAt` null = live; otherwise Porchlight's recording from that wall-clock time. The parent owns it so its own
// controls (the Camera page's moment list) can start playback too.

export function Viewer({
  camera,
  playAt,
  onPlayAt,
  onVideo,
  onClock,
}: {
  camera: Camera;
  playAt: number | null;
  onPlayAt: (t: number | null) => void;
  onVideo?: (v: HTMLVideoElement | null) => void;
  onClock?: (t: number | null) => void; // where playback is now (null = live)
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [playClock, setPlayClock] = useState<number | null>(playAt);
  const [preview, setPreview] = useState<number | null>(null); // under the finger while the strip is dragged
  const [fps, setFps] = useState<number | null>(null);

  useEffect(() => {
    setPlayClock(playAt);
  }, [playAt]);
  useEffect(() => {
    onVideo?.(video);
  }, [video, onVideo]);
  const onClockRef = useRef(onClock);
  onClockRef.current = onClock;
  useEffect(() => {
    onClockRef.current?.(playAt === null ? null : playClock);
  }, [playAt, playClock]);

  /** A time at (or within 10 s of) now goes back to live. */
  function seek(t: number) {
    onPlayAt(t >= Date.now() / 1000 - 10 ? null : Math.floor(t));
  }

  // A camera with privacy zones: only the player's own fullscreen (the black overlay comes along). iPhone Safari's
  // fullscreen is the bare <video>, which would show the zones, so there's no full-screen button there. The snapshot
  // burns the zones into the picture (snapshot.ts).
  const privacy = !!camera.privacy?.length;
  const canFullscreen = !privacy || typeof document.documentElement.requestFullscreen === "function";

  function fullscreen() {
    const v = video as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    const bare = privacy ? undefined : () => v?.webkitEnterFullscreen?.();
    if (frame.current?.requestFullscreen) frame.current.requestFullscreen().catch(() => bare?.());
    else bare?.(); // iPhone Safari only allows fullscreen on the <video> itself
  }

  const live = playAt === null;

  /** The frame on screen, named for its wall-clock second (live: now; a recording: where it's playing). */
  async function snapshot(): Promise<File> {
    if (!video) throw new Error("no picture yet");
    const at = live ? Date.now() / 1000 : playClock ?? Date.now() / 1000;
    return frameStill(video, camera.privacy, camera.id, at);
  }

  return (
    <>
      <div className="player" ref={frame}>
        {live ? (
          <LiveVideo key={camera.id} stream={camera.full} label={`${camera.name} live`} media="video,audio" fit="contain" onVideo={setVideo} privacy={camera.privacy} />
        ) : (
          <RecordingPlayer cameraId={camera.id} t={playAt} preview={preview} label={`${camera.name} recording`} onTime={setPlayClock} onVideo={setVideo} onFps={setFps} />
        )}
        {live ? (
          <span className="pill pill-lg">
            <span className="dot" />
            LIVE
          </span>
        ) : (
          <span className="pill pill-lg pill-playback">
            <span className="dot" />
            PLAYBACK <span className="mono">{playClock ? clockSec(playClock) : ""}</span>
          </span>
        )}
        <div className="player-actions">
          <SnapshotButton grab={snapshot} disabled={!video} />
          {canFullscreen && (
            <button type="button" className="icon-button solid" aria-label="Full screen" onClick={fullscreen}>
              <Icon name="fullscreen" size={20} />
            </button>
          )}
        </div>
      </div>

      {camera.recorded && (
        <>
          <Scrubber cameraId={camera.id} at={live ? null : playClock} live={live} onSeek={seek} onScrub={setPreview} />
          {!live && <FrameSteps step={(n) => video && stepFrames(video, n, fps)} fps={fps} />}
          <div className="rewind" role="group" aria-label="Play recording">
            {!live && (
              <button type="button" className="chip-button live-button" onClick={() => onPlayAt(null)}>
                <span className="dot" /> Back to live
              </button>
            )}
            {[
              [30, "−30 s"],
              [300, "−5 min"],
              [3600, "−1 h"],
            ].map(([s, label]) => (
              <button key={label} type="button" className="chip-button" onClick={() => seek((!live && playClock ? playClock : Date.now() / 1000) - (s as number))}>
                {label}
              </button>
            ))}
          </div>
        </>
      )}
    </>
  );
}

/** Frame-by-frame and one-second steps for a paused recording; `,` / `.` (and with Shift: a second) on a keyboard. */
export function FrameSteps({ step, fps }: { step: (frames: number) => void; fps: number | null }) {
  const f = fps ?? 15;
  const stepRef = useRef(step);
  stepRef.current = step;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "," || e.key === "<") stepRef.current(e.shiftKey ? -f : -1);
      else if (e.key === "." || e.key === ">") stepRef.current(e.shiftKey ? f : 1);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [f]);
  return (
    <div className="frame-steps" role="group" aria-label="Step through the recording">
      <button type="button" className="chip-button" aria-label="Back one second" onClick={() => step(-f)}>
        −1 s
      </button>
      <button type="button" className="chip-button" aria-label="Back one frame" onClick={() => step(-1)}>
        ‹ Frame
      </button>
      <button type="button" className="chip-button" aria-label="Forward one frame" onClick={() => step(1)}>
        Frame ›
      </button>
      <button type="button" className="chip-button" aria-label="Forward one second" onClick={() => step(f)}>
        +1 s
      </button>
    </div>
  );
}
