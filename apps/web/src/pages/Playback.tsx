import { useEffect, useRef, useState } from "react";
import { useOrderedCameras } from "../cameraOrder";
import { Together } from "../components/Together";
import { Viewer } from "../components/Viewer";

// Playback tab: one camera's recording with the scrub strip. Switching cameras keeps the moment in time, so the
// porch and the back yard can be checked at the same second. /playback?camera=<id>&t=<epoch s> opens a given spot.

const KEY = "porchlight.playbackCamera";
const TOGETHER = "together"; // the Together view's "camera": every recorded camera on one timeline

function readQuery(): { camera: string | null; t: number | null } {
  const p = new URLSearchParams(location.search);
  const t = Number(p.get("t"));
  return { camera: p.get("camera"), t: t > 0 ? t : null };
}

function storedCamera(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function PlaybackPage() {
  const cameras = useOrderedCameras().filter((c) => c.recorded); // same order as the Now page
  const [start] = useState(readQuery);
  const [cameraId, setCameraId] = useState<string | null>(() => start.camera ?? storedCamera());
  const together = cameraId === TOGETHER && cameras.length > 1;
  const camera = cameras.find((c) => c.id === cameraId) ?? cameras[0];
  const [playAt, setPlayAt] = useState<number | null>(start.t);
  const clock = useRef<number | null>(start.t);

  useEffect(() => {
    document.title = "Playback · Porchlight";
  }, []);

  // Keep the address shareable (and Back-safe) without adding history entries on every seek.
  useEffect(() => {
    if (!camera) return;
    history.replaceState(history.state, "", `/playback?camera=${encodeURIComponent(together ? TOGETHER : camera.id)}${playAt === null ? "" : `&t=${playAt}`}`);
  }, [camera, playAt, together]);

  function pick(id: string) {
    if (id === (together ? TOGETHER : camera?.id)) return;
    try {
      localStorage.setItem(KEY, id);
    } catch {
      // private mode: just don't remember
    }
    setCameraId(id);
    // same second on the other camera; Together has no live view, so from live it starts a minute back
    const at = clock.current === null ? null : Math.floor(clock.current);
    setPlayAt(id === TOGETHER && at === null ? Math.floor(Date.now() / 1000) - 60 : at);
  }

  return (
    <div className="page">
      <header className="moments-header">
        <h1>Playback</h1>
        <div className="filters" role="group" aria-label="Camera">
          {cameras.map((c) => (
            <button key={c.id} type="button" className="filter" aria-pressed={!together && c.id === camera?.id} onClick={() => pick(c.id)}>
              {c.name}
            </button>
          ))}
          {cameras.length > 1 && (
            <button type="button" className="filter" aria-pressed={together} onClick={() => pick(TOGETHER)}>
              Together
            </button>
          )}
        </div>
      </header>
      {!camera && <p className="hint">{cameras.length === 0 ? "Loading…" : "No camera is recorded."}</p>}
      {together && (
        <Together
          cameras={cameras}
          t={playAt ?? Math.floor(Date.now() / 1000) - 60}
          onT={setPlayAt}
          onClock={(t) => {
            clock.current = t;
          }}
        />
      )}
      {camera && !together && (
        <Viewer key={camera.id} camera={camera} playAt={playAt} onPlayAt={setPlayAt} onClock={(t) => {
            clock.current = t;
          }} />
      )}
      <p className="hint playback-hint">
        {together ? "Every camera at the same second: pausing the large one pauses all. Tap a small one to make it large; pause to step frame by frame." : "Drag the timeline to go back in time. Switching cameras keeps the same moment. Pause to step frame by frame."}
      </p>
    </div>
  );
}
