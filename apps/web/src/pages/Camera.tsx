import { useEffect, useRef, useState } from "react";
import { media, useCameras } from "../api";
import { clock, duration, timeline } from "../format";
import { Icon } from "../components/Icon";
import { Viewer } from "../components/Viewer";
import { useAuth } from "../auth";
import { BackButton } from "../components/Nav";
import { Link, goBack } from "../router";
import { usePagedMoments } from "../usePagedMoments";

function resolution(v: HTMLVideoElement): string {
  const h = Math.min(v.videoWidth, v.videoHeight);
  if (!h) return "live";
  if (h >= 2000) return "4K";
  return `${h}p`;
}

export function CameraPage({ id }: { id: string }) {
  const cameras = useCameras();
  const camera = cameras.find((c) => c.id === id);
  const auth = useAuth();
  const admin = auth.kind === "in" && auth.me.admin; // zones are an admin setting
  const frame = useRef<HTMLDivElement>(null);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const { moments, loading, error, hasMore, olderState, loadOlder } = usePagedMoments(id);
  // null = live; otherwise play Porchlight's recording from this wall-clock time
  const [playAt, setPlayAt] = useState<number | null>(null);

  function play(t: number) {
    setPlayAt(Math.floor(t));
    frame.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  useEffect(() => {
    if (camera) document.title = `${camera.name} · Porchlight`;
  }, [camera]);


  if (cameras.length > 0 && !camera) {
    return (
      <div className="page empty">
        <p>No camera called “{id}”.</p>
        <Link href="/">Back to Now</Link>
      </div>
    );
  }

  const rows = timeline(moments);

  return (
    <div className="page">
      <header className="bar">
        <BackButton label="Back to Now" onClick={() => goBack("/")} />
        <div className="bar-title center">
          <div className="title">{camera?.name ?? " "}</div>
          <div className="mono muted tiny">
            {playAt !== null ? "recording · via Porchlight" : video ? `${resolution(video)} · via Porchlight` : "connecting…"}
          </div>
        </div>
        {camera?.detect && admin ? (
          <Link className="icon-button" href={`/camera/${encodeURIComponent(camera.id)}/zones`} aria-label="Zones">
            <Icon name="zones" size={20} />
          </Link>
        ) : (
          <span className="icon-button" aria-hidden="true" />
        )}
      </header>

      <div ref={frame}>{camera && <Viewer camera={camera} playAt={playAt} onPlayAt={setPlayAt} onVideo={setVideo} />}</div>

      <section className="timeline-wrap" aria-label="Timeline">
        <p className="hint">
          Newest first. Scroll down to go back in time.{" "}
          {camera?.recorded ? "Tap a time to play the recording there; tap a card to open the moment." : "Tap a moment to play it."}
        </p>
        {loading && <p className="hint">Loading…</p>}
        {error && <p className="hint error-text">Can't load moments: {error}</p>}
        {!loading && !error && moments.length === 0 && <p className="hint">Nothing has happened on this camera lately.</p>}
        <ol className="timeline">
          <li className="tl-row tl-quiet">
            <span className="tl-time accent">now</span>
            <span className="tl-dot big accent-bg" />
            <span className="accent small">Live</span>
          </li>
          {rows.map((r, i) =>
            r.kind === "day" ? (
              <li key={`d${i}`} className="tl-day">
                {r.label}
              </li>
            ) : r.kind === "quiet" ? (
              <li key={`q${i}`} className="tl-row tl-quiet">
                <span className="tl-time" />
                <span className="tl-dot" />
                <span className="faint small">quiet · {duration(r.seconds)}</span>
              </li>
            ) : (
              <li key={r.moment.id} className="tl-row">
                {camera?.recorded ? (
                  <button
                    type="button"
                    className="tl-play"
                    aria-label={`Play recording from ${clock(r.moment.start)}`}
                    onClick={() => play(r.moment.start - 5)}
                  >
                    <span className={`tl-time mono ${r.moment.reviewed ? "muted" : ""}`}>{clock(r.moment.start)}</span>
                    <span className={`tl-dot big ${r.moment.reviewed ? "seen-bg" : "accent-bg"}`} />
                  </button>
                ) : (
                  <>
                    <span className={`tl-time mono ${r.moment.reviewed ? "muted" : ""}`}>{clock(r.moment.start)}</span>
                    <span className={`tl-dot big ${r.moment.reviewed ? "seen-bg" : "accent-bg"}`} />
                  </>
                )}
                <Link href={`/moments/${encodeURIComponent(r.moment.id)}`} className="tl-card">
                  <img src={media.thumb(r.moment.id)} alt="" loading="lazy" />
                  <span className="stack">
                    <span className="card-title">{r.moment.title}</span>
                    <span className="muted small">
                      {r.moment.end === null ? "happening now" : duration(r.moment.end - r.moment.start)}
                      {r.moment.severity === "alert" ? " · alert" : ""}
                    </span>
                  </span>
                </Link>
              </li>
            ),
          )}
        </ol>
        {hasMore && (
          <button type="button" className="more-button" onClick={loadOlder} disabled={olderState === "loading"}>
            {olderState === "loading" ? "Loading…" : olderState === "error" ? "Couldn't load. Try again" : "Show earlier"}
          </button>
        )}
      </section>
    </div>
  );
}
