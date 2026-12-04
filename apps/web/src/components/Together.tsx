import { useEffect, useRef, useState } from "react";
import type { Camera } from "../api";
import { clockSec } from "../format";
import { followerMove, mediaTime, wallTime, type Run } from "../scrub";
import { RecordingPlayer, stepFrames } from "./RecordingPlayer";
import { Scrubber } from "./Scrubber";
import { FrameSteps } from "./Viewer";

// Several cameras on one timeline (Playback tab → Together, 2026-10-18; like Protect 7.0's synced playback). One camera
// plays large with sound, the others in small muted tiles; tap a tile to make it the large one. The large one leads:
// twice a second every other camera is brought to the same wall-clock second (a jump when it's off by more than 0.4 s,
// a slightly faster or slower speed for small drift), paused when it's paused. One scrub strip shows everyone's
// recordings and moments; frame steps move them all. Cameras without footage at that second say so in their tile.

interface Slot {
  video: HTMLVideoElement | null;
  runs: Run[] | null;
  jumpedMs: number; // when the sync loop last moved it (performance.now())
}

export function Together({ cameras, t, onT, onClock }: { cameras: Camera[]; t: number; onT: (t: number) => void; onClock?: (t: number) => void }) {
  const [leadId, setLeadId] = useState(cameras[0]?.id);
  const lead = cameras.find((c) => c.id === leadId) ?? cameras[0];
  const others = cameras.filter((c) => c.id !== lead?.id);
  const slots = useRef<Record<string, Slot>>({});
  const [clock, setClock] = useState(t);
  const [fps, setFps] = useState<number | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const [followT, setFollowT] = useState<Record<string, number>>({}); // where each follower was told to load
  const previewing = useRef(false);
  previewing.current = preview !== null;
  const onClockRef = useRef(onClock);
  onClockRef.current = onClock;

  const slot = (id: string): Slot => (slots.current[id] ??= { video: null, runs: null, jumpedMs: 0 });
  const who = useRef({ lead, others });
  who.current = { lead, others };

  // Keep followers on the leader's second (one timer for the view's life: the clock re-renders this 4× a second).
  useEffect(() => {
    const timer = setInterval(() => {
      const { lead, others } = who.current;
      const l = lead && slot(lead.id);
      if (!l?.video || !l.runs) return;
      if (previewing.current) {
        // while the strip is dragged only the large one moves; the others wait and catch up at the release
        for (const c of others) slot(c.id).video?.pause();
        return;
      }
      const now = wallTime(l.runs, l.video.currentTime);
      for (const c of others) {
        const s = slot(c.id);
        const at = s.runs ? mediaTime(s.runs, now) : null;
        if (!s.video || at === null) {
          // its playlist doesn't reach this second: load one around it (at most every 20 s per camera)
          setFollowT((f) => (Math.abs((f[c.id] ?? 0) - now) > 20 ? { ...f, [c.id]: Math.floor(now) } : f));
          continue;
        }
        const ms = performance.now();
        const m = followerMove({
          leader: now,
          follower: wallTime(s.runs!, s.video.currentTime),
          leaderPaused: l.video.paused,
          leaderBusy: l.video.seeking || l.video.readyState < 3, // loading after a seek, or out of data
          followerBusy: s.video.seeking,
          sinceJumpMs: ms - s.jumpedMs,
        });
        if (m.seek) {
          s.video.currentTime = at;
          s.jumpedMs = ms;
        }
        s.video.playbackRate = m.rate;
        if (!m.play && !s.video.paused) s.video.pause();
        if (m.play && s.video.paused) s.video.play().catch(() => {});
      }
    }, 500);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => onClockRef.current?.(clock), [clock]);

  if (!lead) return null;

  function swap(id: string) {
    setLeadId(id);
    onT(Math.floor(clock)); // the new leader starts at the same second
  }

  function step(n: number) {
    const v = slot(lead.id).video;
    if (v) stepFrames(v, n, fps); // the sync loop brings the others to the same second
  }

  return (
    <>
      <div className="player">
        <RecordingPlayer
          key={lead.id}
          cameraId={lead.id}
          t={t}
          preview={preview}
          label={`${lead.name} recording`}
          onTime={setClock}
          onFps={setFps}
          onVideo={(v) => {
            slot(lead.id).video = v; // its play button pauses everyone: the others follow it
          }}
          onLoaded={(runs) => (slot(lead.id).runs = runs)}
        />
        <span className="pill pill-lg pill-playback">
          <span className="dot" />
          {lead.name} <span className="mono">{clockSec(clock)}</span>
        </span>
      </div>
      <div className="together-tiles">
        {others.map((c) => (
          <button key={c.id} type="button" className="together-tile" aria-label={`Show ${c.name} large`} onClick={() => swap(c.id)}>
            <RecordingPlayer
              key={`${c.id}:${lead.id}`}
              cameraId={c.id}
              t={followT[c.id] ?? t}
              label={`${c.name} recording`}
              muted
              controls={false}
              onVideo={(v) => (slot(c.id).video = v)}
              onLoaded={(runs) => (slot(c.id).runs = runs)}
            />
            <span className="tile-name">{c.name}</span>
          </button>
        ))}
      </div>
      <Scrubber cameraId={cameras.map((c) => c.id)} at={clock} live={false} onSeek={(x) => onT(Math.min(Math.floor(x), Math.floor(Date.now() / 1000) - 15))} onScrub={setPreview} />
      <FrameSteps step={step} fps={fps} />
    </>
  );
}
