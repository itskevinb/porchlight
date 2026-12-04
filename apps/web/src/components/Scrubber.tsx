import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";
import { api, useData, type Moment } from "../api";
import { clock, clockSec, clockTick, dayLabel, isHushed, markKind } from "../format";
import { heldCenter, loadRange, mergeSpans, snapToRecorded, tickStep, ticks, ZOOMS, type Span } from "../scrub";

// Scrub strip under the Camera page's player: drag it (or tap a spot) to play the recording from that time.
// The playhead stays in the middle and the footage slides under it. Grey bars = recorded, marks = moments, coloured
// by kind like the Moments filters (people orange, vehicles blue, animals green, packages yellow, alarms red).

/** The mark's classes: its kind (colour), and alert (solid) or hushed (outline). */
export function momentClass(m: Moment): string {
  const kind = markKind(m);
  return `scrubber-moment${kind ? ` kind-${kind}` : ""}${isHushed(m) ? " hushed" : m.severity === "alert" ? " alert" : ""}`;
}

const DRAG_PX = 5; // movement below this is a tap

function useNow(everyMs: number) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

/** Last value that wasn't undefined, so the strip doesn't blank out while the next chunk loads. */
function useLatest<T>(v: T | undefined): T | undefined {
  const ref = useRef(v);
  if (v !== undefined) ref.current = v;
  return ref.current;
}

export function Scrubber({
  cameraId,
  at,
  live,
  onSeek,
  onScrub,
}: {
  cameraId: string | string[]; // several: the Together view's shared strip (recorded stretches and moments of all)
  at: number | null; // playback position (epoch s); ignored while live
  live: boolean;
  onSeek: (t: number) => void; // a time at or near now means "back to live"
  onScrub?: (t: number | null) => void; // the time under the finger while dragging; null when the drag ends
}) {
  const now = useNow(5000);
  const strip = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(360);
  const [zoom, setZoom] = useState(1);
  const [dragCenter, setDragCenter] = useState<number | null>(null);
  const drag = useRef<{ x: number; center: number; moved: boolean } | null>(null);
  const wheelTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScrub = useRef(0);
  const [pending, setPending] = useState<{ t: number; sinceMs: number } | null>(null); // a seek the player hasn't reached yet

  /** At most ~8 previews a second: each one is a video seek. */
  function scrub(t: number) {
    const ms = performance.now();
    if (ms - lastScrub.current < 120) return;
    lastScrub.current = ms;
    onScrub?.(t);
  }

  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const visible = ZOOMS[zoom][0];
  const perPx = visible / Math.max(width, 1);
  const held = live ? null : heldCenter(pending, at, performance.now());
  const center = dragCenter ?? (live || at === null ? now : held ?? at);

  // Forget the held time once the player gets there (or gives up: a seek that never lands lets go after 8 s).
  useEffect(() => {
    if (!pending) return;
    if (held === null) return setPending(null);
    const timer = setTimeout(() => setPending(null), 8000 - (performance.now() - pending.sinceMs));
    return () => clearTimeout(timer);
  }, [pending, held]);
  const from = center - visible / 2;
  const to = center + visible / 2;
  const x = (t: number) => (t - from) / perPx;

  const range = loadRange(center);
  const ids = Array.isArray(cameraId) ? cameraId : [cameraId];
  const key = `${ids.join(",")}:${range.after}`;
  const spans =
    useLatest(
      useData(`rec:${key}`, async () => mergeSpans((await Promise.all(ids.map((id) => api.recordings(id, range.after, Math.min(range.before, Date.now() / 1000 + 60))))).flat()), 60_000).data,
    ) ?? [];
  const moments =
    useLatest(
      useData(`scrub:${key}`, async () => (await Promise.all(ids.map((id) => api.moments({ camera: id, after: range.after, before: range.before, limit: 2000 })))).flat().sort((a, b) => b.start - a.start), 60_000).data,
    ) ?? [];

  const clampT = (t: number) => Math.min(t, now);

  function seek(t: number) {
    const snapped = t >= now - 10 ? now : snapToRecorded(t, spans);
    if (snapped === null) return;
    setPending(snapped >= now - 10 ? null : { t: snapped, sinceMs: performance.now() });
    onSeek(snapped);
  }

  /** A tap near a moment's mark plays that moment (5 s early); elsewhere, that spot. */
  function tapTime(px: number): number {
    const t = from + px * perPx;
    const hit = moments.find((m) => Math.abs(x(m.start) - px) <= 10 || (t >= m.start && t <= (m.end ?? now)));
    return hit ? hit.start - 5 : t;
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, center, moved: false };
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    if (!d.moved && Math.abs(dx) < DRAG_PX) return;
    d.moved = true;
    const t = clampT(d.center - dx * perPx);
    setDragCenter(t);
    scrub(t);
  }

  function onPointerUp(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    onScrub?.(null);
    if (d.moved) {
      seek(clampT(d.center - (e.clientX - d.x) * perPx));
    } else {
      const rect = e.currentTarget.getBoundingClientRect();
      seek(clampT(tapTime(e.clientX - rect.left)));
    }
    setDragCenter(null);
  }

  function onPointerCancel() {
    const d = drag.current;
    drag.current = null;
    if (d?.moved) {
      onScrub?.(null);
      if (dragCenter !== null) seek(dragCenter); // iOS cancels on a system gesture: play where the finger was, not stay paused (WEB-20)
    }
    setDragCenter(null);
  }

  // Trackpad / mouse wheel: sideways pans, ctrl (pinch) zooms. Plays once the wheel settles.
  function onWheel(e: WheelEvent<HTMLDivElement>) {
    if (e.ctrlKey) {
      if (Math.abs(e.deltaY) > 4) setZoom((z) => Math.max(0, Math.min(ZOOMS.length - 1, z + (e.deltaY > 0 ? 1 : -1))));
      return;
    }
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0;
    if (!delta) return;
    const next = clampT((dragCenter ?? center) + delta * perPx);
    setDragCenter(next);
    if (wheelTimer.current) clearTimeout(wheelTimer.current);
    wheelTimer.current = setTimeout(() => {
      seek(next);
      setDragCenter(null);
    }, 400);
  }

  useEffect(() => () => void (wheelTimer.current && clearTimeout(wheelTimer.current)), []);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const step = visible / 12;
    if (e.key === "ArrowLeft") seek(center - step);
    else if (e.key === "ArrowRight") seek(clampT(center + step));
    else if (e.key === "End") seek(now);
    else return;
    e.preventDefault();
  }

  const step = tickStep(visible, width);
  const shownSpans = spans.filter((s: Span) => s.end > from && s.start < to);
  const shownMoments = moments.filter((m: Moment) => (m.end ?? now) > from && m.start < to);
  const day = dayLabel(center, new Date(now * 1000));
  const playing = live && dragCenter === null ? "Live" : clockSec(center);

  return (
    <div className="scrubber">
      <div className="scrubber-head">
        <span className="mono small">
          {day !== "Today" && <span className="muted">{day} · </span>}
          <span className={live && dragCenter === null ? "accent" : ""}>{playing}</span>
        </span>
        <div className="scrubber-zoom" role="group" aria-label="Timeline zoom">
          {ZOOMS.map(([, label], i) => (
            <button key={label} type="button" className="scrubber-zoom-btn" aria-pressed={zoom === i} onClick={() => setZoom(i)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div
        ref={strip}
        className={`scrubber-strip${dragCenter !== null ? " dragging" : ""}`}
        role="slider"
        tabIndex={0}
        aria-label="Recording timeline: drag or use the arrow keys to move through time"
        aria-valuemin={Math.floor(range.after)}
        aria-valuemax={Math.floor(now)}
        aria-valuenow={Math.floor(center)}
        aria-valuetext={live ? "Live" : `${day} ${clockSec(center)}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onWheel={onWheel}
        onKeyDown={onKeyDown}
      >
        {now < to && <div className="scrubber-future" style={{ left: Math.max(0, x(now)) }} />}
        {shownSpans.map((s) => (
          <div key={s.start} className="scrubber-rec" style={{ left: x(s.start), width: Math.max(2, (s.end - s.start) / perPx) }} />
        ))}
        {shownMoments.map((m) => (
          <div
            key={m.id}
            className={momentClass(m)}
            style={{ left: x(m.start), width: Math.max(3, ((m.end ?? now) - m.start) / perPx) }}
            title={`${clock(m.start)} ${m.title}`}
          />
        ))}
        {ticks(from, to, step).map((t) => (
          <div key={t} className="scrubber-tick" style={{ left: x(t) }}>
            <span className="mono">{clockTick(t)}</span>
          </div>
        ))}
        <div className="scrubber-playhead" />
      </div>
    </div>
  );
}
