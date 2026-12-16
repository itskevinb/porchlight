import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { api, faces as facesApi, feedback, media, stars, useCameras, useData, watches, type FaceRow } from "../api";
import { useAuth } from "../auth";
import { FaceSheet } from "../components/FaceSheet";
import { ShareLinkSheet } from "../components/ShareLink";
import { useSharesOn } from "../shares";
import { approachNote, clipKey, clockSec, countOf, dayLabel, duration, hushNote, offsiteNote, packageNote } from "../format";
import { Icon, PlayPause } from "../components/Icon";
import { BackButton } from "../components/Nav";
import { moveTo, stepFrames, useFrameRate } from "../components/RecordingPlayer";
import { SnapshotButton } from "../components/SnapshotButton";
import { FrameSteps } from "../components/Viewer";
import { momentStill } from "../snapshot";
import { Link, goBack } from "../router";

// The server pads clips by 3 s each side (app.ts, /clip.mp4).
const PAD = 3;
const SCRUB_SEEK_MS = 120; // at most ~8 seeks a second while a finger drags (same as the Playback strip)

export function MomentPage({ id }: { id: string }) {
  const { data: m, error, reload } = useData(`moment:${id}`, () => api.moment(id), 15_000);
  const video = useRef<HTMLVideoElement | null>(null);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const videoRef = useCallback((el: HTMLVideoElement | null) => {
    video.current = el;
    setVideoEl(el);
  }, []);
  const [fps, setFps] = useState<number | null>(null);
  const started = useRef(false); // the clip has played, been stepped or scrubbed: its frame, not the poster, is on screen
  useFrameRate(videoEl, setFps);
  const [playing, setPlaying] = useState(false);
  const [pos, setPos] = useState(0); // seconds into the clip
  const [dragPos, setDragPos] = useState<number | null>(null); // where the finger is while scrubbing
  const drag = useRef<{ wasPlaying: boolean; lastSeek: number } | null>(null);
  const [failedClip, setFailedClip] = useState<string | null>(null); // clipKey of the clip that failed to load
  const [shared, setShared] = useState<string | null>(null);
  const [saving, setSaving] = useState<"idle" | "loading" | "ready" | "failed">("idle");
  const clipFile = useRef<File | null>(null);
  const markedRef = useRef(false);
  const auth = useAuth();
  const admin = auth.kind === "in" && auth.me.admin;
  const cam = useCameras().find((c) => c.id === m?.cameraId);
  const faceCam = cam?.faces ?? false;
  const sharesOn = useSharesOn();
  const [sharing, setSharing] = useState(false);
  const faces = useData(m && faceCam && m.end !== null ? `moment-faces:${id}` : null, () => facesApi.ofMoment(id));
  const [naming, setNaming] = useState<FaceRow[] | null>(null);
  // My alerts described in words that matched this moment (Claude's "no"s left out)
  const matched = useData(m ? `moment-watches:${id}` : null, () => watches.ofMoment(id).catch(() => []), 30_000);
  const mine = (matched.data ?? []).filter((x) => x.status !== "rejected");
  const [marking, setMarking] = useState<string | null>(null); // a note or an error after marking
  const [deleting, setDeleting] = useState<"idle" | "confirm" | "busy">("idle");
  const [deleteError, setDeleteError] = useState<string | null>(null);
  useEffect(() => {
    if (deleting !== "confirm") return;
    const t = setTimeout(() => setDeleting("idle"), 6000); // a stray tap much later mustn't delete it (WEB-23)
    return () => clearTimeout(t);
  }, [deleting]);

  // Star (anyone who sees the camera, stars.ts): shown at once, put back if the server says no
  const [star, setStar] = useState<{ on: boolean; error?: string } | null>(null);
  const starred = star?.on ?? !!m?.starred;
  async function toggleStar() {
    const on = !starred;
    setStar({ on });
    try {
      setStar({ on: await stars.set(id, on) });
      reload();
    } catch (err) {
      setStar({ on: !on, error: err instanceof Error ? err.message : String(err) });
    }
  }

  async function setIncorrect(on: boolean) {
    setMarking("…");
    try {
      await (on ? feedback.incorrect(id) : feedback.correct(id));
      setMarking(on ? "Marked incorrect: look-alikes here will be hushed too" : "Not hushed any more");
      reload();
    } catch (err) {
      setMarking(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    if (m) document.title = `${m.title} · Porchlight`;
    // Opening a moment counts as seeing it.
    if (m && !m.reviewed && !markedRef.current) {
      markedRef.current = true;
      api.markReviewed([m.id]).catch(() => (markedRef.current = false));
    }
  }, [m]);

  if (!m) {
    return (
      <div className="page">
        <header className="bar">
          <BackButton label="Back to Moments" onClick={() => goBack("/moments")} />
        </header>
        <p className="hint">{error === "Not found" ? "This moment is gone (older than what Porchlight keeps)." : error ? `Can't load it: ${error}` : "Loading…"}</p>
      </div>
    );
  }

  const ongoing = m.end === null;
  // A clip asked for while the moment was still happening fails; once it ends, that failure no longer applies.
  const clipFailed = failedClip === clipKey(m);
  const clipStart = Math.floor(m.start - PAD);
  const clipEnd = Math.ceil((m.end ?? Date.now() / 1000) + PAD);
  const len = Math.max(1, clipEnd - clipStart);
  const total = video.current?.duration && Number.isFinite(video.current.duration) ? video.current.duration : len;
  const pct = (s: number) => `${Math.min(100, Math.max(0, (s / len) * 100))}%`;

  function toggle() {
    const v = video.current;
    if (!v) return;
    // A play() rejection is a pause/seek interrupting it or autoplay being blocked, not a broken clip: the button shows.
    if (v.paused) v.play().catch(() => {});
    else v.pause();
  }

  // Scrub: tap to jump, or drag and the picture follows the finger (paused while dragging, playing again after if it was).
  function at(e: PointerEvent<HTMLDivElement>): number {
    const box = e.currentTarget.getBoundingClientRect();
    return Math.min(total, Math.max(0, ((e.clientX - box.left) / box.width) * total));
  }

  function onScrubDown(e: PointerEvent<HTMLDivElement>) {
    const v = video.current;
    if (!v || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { wasPlaying: !v.paused, lastSeek: performance.now() };
    started.current = true;
    v.pause();
    const t = at(e);
    setDragPos(t);
    moveTo(v, t);
  }

  function onScrubMove(e: PointerEvent<HTMLDivElement>) {
    const v = video.current;
    const d = drag.current;
    if (!v || !d) return;
    const t = at(e);
    setDragPos(t);
    if (performance.now() - d.lastSeek >= SCRUB_SEEK_MS) {
      d.lastSeek = performance.now();
      moveTo(v, t);
    }
  }

  function onScrubUp(e: PointerEvent<HTMLDivElement>) {
    const v = video.current;
    const d = drag.current;
    drag.current = null;
    setDragPos(null);
    if (!v || !d) return;
    const t = at(e);
    v.currentTime = t; // exact frame where the finger let go (fastSeek lands on a keyframe)
    setPos(t);
    if (d.wasPlaying) v.play().catch(() => {});
  }

  function onScrubCancel() {
    const d = drag.current;
    drag.current = null;
    setDragPos(null);
    if (d?.wasPlaying) video.current?.play().catch(() => {});
  }

  function onScrubKey(e: KeyboardEvent<HTMLDivElement>) {
    const v = video.current;
    const step = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (!v || !step) return;
    e.preventDefault();
    started.current = true;
    v.currentTime = Math.min(total, Math.max(0, v.currentTime + step * (e.shiftKey ? 5 : 1)));
  }

  const shown = dragPos ?? pos;

  // Snapshot: what's on screen, zones burnt in (snapshot.ts, momentStill): the clip's frame once it has played or
  // been stepped, before that (and with no clip) the moment's snapshot under the poster.
  function snapshot(): Promise<File> {
    return momentStill({
      cameraId: m!.cameraId,
      momentStart: m!.start,
      clipStart,
      privacy: cam?.privacy,
      video: clipFailed ? null : video.current,
      started: started.current,
      fetchSnapshot: async () => {
        const r = await fetch(media.snapshot(m!.id));
        if (!r.ok) throw new Error(String(r.status));
        return r.blob();
      },
    });
  }

  // Save clip. On iPhone a download only reaches Files, and slowly; the share sheet with the video attached has
  // "Save Video", which puts it in Photos (the clip is already H.264 + AAC MP4). Elsewhere it's a plain download.
  // iOS opens the sheet only shortly after a tap: when fetching the clip took too long, the button turns into
  // "Tap to save" and the next tap opens it with the clip already loaded.
  async function saveClip() {
    const name = `${m!.cameraId}-${m!.id}.mp4`;
    try {
      if (!clipFile.current) {
        setSaving("loading");
        const r = await fetch(media.clip(m!.id));
        if (!r.ok) throw new Error(String(r.status));
        clipFile.current = new File([await r.blob()], name, { type: "video/mp4" });
      }
      const file = clipFile.current;
      if (navigator.canShare?.({ files: [file] })) {
        setSaving("ready");
        await navigator.share({ files: [file] });
      } else {
        const url = URL.createObjectURL(file);
        const a = Object.assign(document.createElement("a"), { href: url, download: name });
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      setSaving("idle");
    } catch (err) {
      const e = err instanceof Error ? err.name : "";
      if (e === "AbortError") setSaving("idle"); // share sheet dismissed
      else if (e === "NotAllowedError" && clipFile.current) setSaving("ready"); // too long since the tap: tap again
      else setSaving("failed");
    }
  }

  // Delete (admins): the moment, its video and its pictures, then back to the list.
  async function deleteThis() {
    setDeleting("busy");
    setDeleteError(null);
    try {
      const r = await api.deleteMoments([m!.id]);
      if (!r.deleted.length) throw new Error(r.skipped[0]?.why === "still happening" ? "It's still happening. Try again once it ends." : "It's already gone.");
      goBack("/moments");
    } catch (e) {
      setDeleting("idle");
      setDeleteError(`Couldn't delete: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function share() {
    const url = location.href;
    try {
      if (navigator.share) await navigator.share({ title: m!.title, url });
      else {
        await navigator.clipboard.writeText(url);
        setShared("Link copied");
      }
    } catch {
      // share sheet dismissed
    }
  }

  const day = dayLabel(m.start);

  return (
    <div className="page">
      <header className="bar">
        <BackButton label="Back to Moments" onClick={() => goBack("/moments")} />
        <div className="bar-title">
          <div className="title">{m.title}</div>
          <div className="muted small">
            {m.cameraName} ·{" "}
            <span className="mono">
              {day} {clockSec(m.start)} · {ongoing ? "still happening" : duration(m.end! - m.start)}
            </span>
          </div>
        </div>
      </header>

      <div className="clip">
        <div className="player">
          {clipFailed ? (
            <>
              <img className="still" src={media.snapshot(m.id)} alt={m.title} />
              <span className="pill pill-lg">{ongoing ? "Recording. Clip ready when it ends" : "Clip unavailable, showing the snapshot"}</span>
            </>
          ) : (
            <video
              ref={videoRef}
              src={media.clip(m.id)}
              poster={media.snapshot(m.id)}
              playsInline
              preload="metadata"
              onClick={toggle}
              onPlay={() => {
                started.current = true;
                setPlaying(true);
              }}
              onPause={() => setPlaying(false)}
              onTimeUpdate={(e) => setPos(e.currentTarget.currentTime)}
              onError={() => setFailedClip(clipKey(m))}
            />
          )}
          <div className="player-actions">
            <SnapshotButton grab={snapshot} />
          </div>
        </div>
        {!clipFailed && (
          <div className="scrub-row">
            <button type="button" className="play" onClick={toggle} aria-label={playing ? "Pause" : "Play"}>
              <PlayPause playing={playing} />
            </button>
            <div className="scrub-col">
              <div
                className={`scrub${dragPos !== null ? " dragging" : ""}`}
                onPointerDown={onScrubDown}
                onPointerMove={onScrubMove}
                onPointerUp={onScrubUp}
                onPointerCancel={onScrubCancel}
                onKeyDown={onScrubKey}
                role="slider"
                tabIndex={0}
                aria-label="Scrub through the clip"
                aria-valuemin={0}
                aria-valuemax={Math.round(total)}
                aria-valuenow={Math.round(shown)}
                aria-valuetext={clockSec(clipStart + shown)}
              >
                <div className="onscreen" style={{ left: pct(m.start - clipStart), width: pct((m.end ?? clipEnd) - m.start) }} />
                <div className="playhead" style={{ left: `${Math.min(100, (shown / total) * 100)}%` }} />
              </div>
              <div className="scrub-labels mono">
                <span>{clockSec(clipStart)}</span>
                <span>{dragPos !== null ? clockSec(clipStart + dragPos) : m.objects[0] ? `${m.objects[0]} on screen` : "motion"}</span>
                <span>{clockSec(clipEnd)}</span>
              </div>
            </div>
          </div>
        )}
        {!clipFailed && <FrameSteps step={(n) => {
          if (!video.current) return;
          started.current = true;
          stepFrames(video.current, n, fps);
        }} fps={fps} />}
      </div>

      <section className="details" aria-label="Details">
        <div className="details-head">
          <Icon name="sparkle" size={16} /> {m.verdict?.description ? "What happened" : "What was seen"}
        </div>
        {m.verdict?.description && <p className="details-text">{m.verdict.description}</p>}
        {m.delivery && (
          <p className="details-text">
            <strong>{m.delivery.left ? "Package left." : "Package taken."}</strong> {m.delivery.description}
          </p>
        )}
        {m.loiter && <p className="details-text"><strong>Stayed {duration(m.loiter.seconds)}.</strong></p>}
        {packageNote(m) && <p className="small muted">{packageNote(m)}</p>}
        {offsiteNote(m) && <p className="small muted">{offsiteNote(m)}</p>}
        {faces.data && faces.data.faces.length > 0 && (
          <div className="moment-faces">
            {visits(faces.data.faces).map((v) => {
              const who = faces.data!.people.find((p) => p.id === v[0].person);
              const label = who ? (who.ignore ? "Not a person" : who.name) : admin ? "Who's this?" : "Not named";
              const best = v[0];
              return (
                <button key={best.track} type="button" className="moment-face" disabled={!admin} onClick={() => setNaming(v)}>
                  <img className="face face-md" src={facesApi.momentCrop(m.id, best.id)} alt="" />
                  <span className={who ? "small" : "small muted"}>{label}</span>
                </button>
              );
            })}
          </div>
        )}
        {mine.map((x) => (
          <p key={x.text} className="details-text">
            <strong>Your alert: {x.text}.</strong>{x.description && !m.verdict?.description ? ` ${x.description}` : ""}
          </p>
        ))}
        <div className="chips">
          {approachNote(m) && <span className="chip">{approachNote(m)}</span>}
          {m.unusual && <span className="chip chip-unusual">unusual: {m.unusual.why}</span>}
          {m.who?.map((n) => (
            <span key={n} className="chip">
              {n}
            </span>
          ))}
          {m.verdict && (
            <span className={m.verdict.status === "hushed" ? "chip chip-hushed" : "chip"}>
              {m.verdict.status === "verified" ? "checked by Claude" : m.verdict.status === "hushed" ? hushNote(m) : "Claude wasn't sure"}
            </span>
          )}
          {m.objects.map((o) => (
            <span key={o} className="chip">
              {countOf(o, 1)}
            </span>
          ))}
          {m.zones.map((z) => (
            <span key={z} className="chip">
              zone: {z.replace(/_/g, " ")}
            </span>
          ))}
          <span className="chip">{m.severity === "alert" ? "alert" : "detection"}</span>
        </div>
      </section>

      {naming && faces.data && (
        <FaceSheet
          image={facesApi.momentCrop(m.id, naming[0].id)}
          ids={naming.map((f) => f.id)}
          people={faces.data.people}
          current={naming[0].person}
          onDone={() => {
            setNaming(null);
            faces.reload();
            reload(); // the title and name chips
          }}
          onClose={() => setNaming(null)}
        />
      )}

      {sharing && <ShareLinkSheet momentId={m.id} onClose={() => setSharing(false)} />}

      <section className="actions" aria-label="Actions">
        <button type="button" className="action" onClick={saveClip} disabled={saving === "loading" || m.end === null}>
          <Icon name="download" size={18} />{" "}
          {saving === "loading" ? "Getting clip…" : saving === "ready" ? "Tap to save" : saving === "failed" ? "Couldn't save, retry" : "Save clip"}
        </button>
        <button type="button" className="action" onClick={share}>
          <Icon name="share" size={18} /> {shared ?? "Share"}
        </button>
        {m.eventIds.length > 0 && (
          <Link className="action" href={`/moments?like=${encodeURIComponent(m.id)}`}>
            <Icon name="search" size={18} /> More like this
          </Link>
        )}
        <Link className={m.eventIds.length > 0 ? "action" : "action wide"} href={`/camera/${encodeURIComponent(m.cameraId)}`}>
          Open live
        </Link>
        {admin && sharesOn && cam && !cam.indoor && m.end !== null && (
          <button type="button" className="action wide" onClick={() => setSharing(true)}>
            <Icon name="share" size={18} /> Share a link
          </button>
        )}
        <button type="button" className="action wide" aria-pressed={starred} onClick={toggleStar}>
          <Icon name={starred ? "starFilled" : "star"} size={18} /> {starred ? "Starred" : "Star"}
        </button>
        {star?.error && <p className="hint wide error-text">{star.error}</p>}
        {admin && m.eventIds.length > 0 && !m.objects.some((o) => o.endsWith("_alarm")) && (
          <button type="button" className="action wide" disabled={marking === "…"} onClick={() => setIncorrect(m.verdict?.actual !== "marked_incorrect" && m.verdict?.actual !== "looks_like_marked")}>
            {m.verdict?.actual === "marked_incorrect" ? "Not incorrect after all" : m.verdict?.actual === "looks_like_marked" ? "This one is real" : "Mark incorrect"}
          </button>
        )}
        {marking && marking !== "…" && <p className="hint wide">{marking}</p>}
        {admin && m.end !== null && (
          <button
            type="button"
            className={deleting === "confirm" ? "action wide danger-action confirm" : "action wide danger-action"}
            disabled={deleting === "busy"}
            onClick={() => (deleting === "confirm" ? deleteThis() : setDeleting("confirm"))}
          >
            <Icon name="trash" size={18} />{" "}
            {deleting === "busy" ? "Deleting…" : deleting === "confirm" ? "Tap again: delete this and its video for good" : "Delete"}
          </button>
        )}
        {deleteError && <p className="hint wide error-text">{deleteError}</p>}
      </section>
    </div>
  );
}

/** A moment's faces grouped by visit (track), each visit's widest face first. */
function visits(rows: FaceRow[]): FaceRow[][] {
  const by = new Map<string, FaceRow[]>();
  for (const f of rows) by.set(f.track, [...(by.get(f.track) ?? []), f]);
  return [...by.values()].map((v) => v.sort((a, b) => b.w - a.w));
}
