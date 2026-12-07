import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { api, useCameras, useData, type Camera, type Moment } from "../api";
import { badgeFor, chipHref, clock, countOf, DAYS, duration } from "../format";
import { partsAt } from "../zone";
import { Icon } from "../components/Icon";
import { LiveVideo } from "../components/LiveVideo";
import { SnapshotTile } from "../components/SnapshotTile";
import { moveTo, orderTiles, useTileKind, useTilePrefs, type TilePrefs } from "../tiles";
import { setTileOrder } from "../auth";
import { useOrderedCameras } from "../cameraOrder";
import { Link } from "../router";
import { HealthBanner } from "../components/HealthBanner";

// "Since you last looked" = since the app was last hidden or left this page, kept per device.
const KEY = "porchlight.lastLooked";
const DAY = 24 * 3600;

function readLastLooked(): number {
  const now = Date.now() / 1000;
  let v = 0;
  try {
    v = Number(localStorage.getItem(KEY)) || 0;
  } catch {
    // private mode: fall back to the last day
  }
  if (!v) return now - DAY;
  return Math.min(Math.max(v, now - 7 * DAY), now - 60);
}

function saveLastLooked() {
  try {
    localStorage.setItem(KEY, String(Math.floor(Date.now() / 1000)));
  } catch {
    // ignore
  }
}

function useClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(t);
  }, []);
  return now;
}


export function NowPage() {
  const now = useClock();
  const [since, setSince] = useState(readLastLooked);

  useEffect(() => {
    document.title = "Porchlight";
    const onVisibility = () => {
      if (document.visibilityState === "hidden") saveLastLooked();
      else setSince(readLastLooked());
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      saveLastLooked();
    };
  }, []);

  const cameras = useCameras();
  const saved = useOrderedCameras();
  const [editing, setEditing] = useState<string[] | null>(null); // the order being arranged, or null
  // after Done: the new order until the save lands (it snapped back to the old one meanwhile, or for good if it failed: WEB-8)
  const [pending, setPending] = useState<string[] | null>(null);
  const ordered = editing ? orderTiles(cameras, editing) : pending ? orderTiles(cameras, pending) : saved;
  const prefs = useTilePrefs();
  const kind = useTileKind(prefs);
  const summary = useData(`summary:${since}`, () => api.summary(since), 30_000);
  const recent = useData(`moments:since:${since}`, () => api.moments({ after: since, limit: 2000 }), 30_000);
  const s = summary.data;
  const objects = s ? Object.entries(s.objects).sort((a, b) => b[1] - a[1]) : [];

  return (
    <div className="page page-wide">
      <header className="now-header">
        <div className="row-between">
          <div className="brand">
            <Icon name="logo" size={26} color="var(--accent)" />
            <span>Porchlight</span>
          </div>
          <span className="now-header-right">
            <span className="mono muted small">
              {DAYS[partsAt(now.getTime() / 1000).weekday]} {clock(now.getTime() / 1000)}
            </span>
            <Link href="/settings" className="icon-button" aria-label="Settings">
              <Icon name="settings" size={22} color="var(--muted)" />
            </Link>
          </span>
        </div>
        <Link href="/ask" className="ask-box">
          <Icon name="ask" size={20} color="var(--info)" />
          Ask: “did a package come today?”
        </Link>
      </header>

      <section className="since" aria-label="Since you last looked">
        <div className="row-between">
          <h2>
            Since you last looked <span className="muted">· {duration(now.getTime() / 1000 - since)}</span>
          </h2>
          {s && s.unreviewed > 0 ? (
            <Link href="/moments" className="review-link">
              Review {s.unreviewed}
            </Link>
          ) : (
            s && <span className="muted small">All seen</span>
          )}
        </div>
        <div className="chips">
          {!s && !summary.error && <span className="chip chip-quiet">Loading…</span>}
          {summary.error && !s && <span className="chip chip-quiet">Can't reach Porchlight right now</span>}
          {s && objects.length === 0 && <span className="chip chip-quiet">Nothing new</span>}
          {objects.map(([label, n]) => (
            <Link key={label} href={chipHref(label, since)} className="chip chip-link">
              <b>{n}</b> {countOf(label, n)}
            </Link>
          ))}
          {s && s.hushed > 0 && (
            <Link href={chipHref("hushed", since)} className="chip chip-hushed chip-link">
              {s.hushed} hushed
            </Link>
          )}
        </div>
      </section>

      <HealthBanner />

      {cameras.length > 1 && (
        <div className="tiles-bar">
          {editing ? (
            <>
              <button type="button" className="text-button" onClick={() => setEditing(cameras.map((c) => c.id))}>
                Reset
              </button>
              <span className="muted small">Drag to arrange</span>
              <button
                type="button"
                className="text-button strong"
                onClick={() => {
                  const order = editing;
                  setEditing(null);
                  setPending(order);
                  void setTileOrder(order).then(() => setPending(null), () => {}); // the order stays on screen; it's saved next time if this failed
                }}
              >
                Done
              </button>
            </>
          ) : (
            <button type="button" className="text-button" onClick={() => setEditing(ordered.map((c) => c.id))}>
              Edit
            </button>
          )}
        </div>
      )}

      <Tiles
        cameras={ordered}
        editing={!!editing}
        onEdit={() => setEditing(ordered.map((c) => c.id))}
        onMove={(from, to) => setEditing((o) => (o ? moveTo(orderTiles(cameras, o).map((c) => c.id), from, to) : o))}
        render={(c, edit) => (
          <Tile
            camera={c}
            kind={edit ? "snapshots" : kind}
            every={edit ? 10 : prefs.every}
            editing={edit}
            moments={recent.data?.filter((m) => m.cameraId === c.id) ?? []}
          />
        )}
      />
    </div>
  );
}

const HOLD_MS = 500;
const SLOP_PX = 10;

/**
 * The camera grid. Hold a tile (or tap Edit) to arrange: tiles wiggle, show stills instead of live video (moving a
 * playing video element around can stall it), and follow the finger; arrows do the same by tap. The arrangement is
 * saved when Done is tapped, to the person (every device they use).
 */
function Tiles({
  cameras,
  editing,
  onEdit,
  onMove,
  render,
}: {
  cameras: Camera[];
  editing: boolean;
  onEdit: () => void;
  onMove: (from: number, to: number) => void;
  render: (c: Camera, editing: boolean) => ReactNode;
}) {
  const grid = useRef<HTMLElement>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const hold = useRef<{ timer: number; x: number; y: number; id: string } | null>(null);
  const swallowClick = useRef(false);

  const cancelHold = () => {
    if (hold.current) clearTimeout(hold.current.timer);
    hold.current = null;
  };
  useEffect(() => cancelHold, []);

  // iOS decides at touch start whether a gesture scrolls, so a drag that starts with a hold (before touch-action:none
  // applies) would scroll the page and cancel the drag. A non-passive touchmove stops the scroll while dragging.
  const draggingRef = useRef<string | null>(null);
  draggingRef.current = dragging;
  useEffect(() => {
    const el = grid.current;
    if (!el) return;
    const stop = (e: TouchEvent) => draggingRef.current && e.cancelable && e.preventDefault();
    el.addEventListener("touchmove", stop, { passive: false });
    return () => el.removeEventListener("touchmove", stop);
  }, []);

  // The tile under the finger, by position (the dragged tile itself included).
  const indexAt = (x: number, y: number) => {
    const tiles = [...(grid.current?.querySelectorAll<HTMLElement>("[data-tile]") ?? [])];
    return tiles.findIndex((t) => {
      const r = t.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    });
  };

  const down = (id: string) => (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest(".tile-arrows")) return;
    if (editing) {
      draggingRef.current = id;
      setDragging(id);
      return;
    }
    hold.current = {
      x: e.clientX,
      y: e.clientY,
      id,
      timer: window.setTimeout(() => {
        hold.current = null;
        swallowClick.current = true; // the release after a hold isn't a tap on the camera
        navigator.vibrate?.(10);
        onEdit();
        draggingRef.current = id;
        setDragging(id);
      }, HOLD_MS),
    };
  };

  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const h = hold.current;
    if (h && Math.hypot(e.clientX - h.x, e.clientY - h.y) > SLOP_PX) cancelHold(); // a scroll, not a hold
  };

  // While dragging, the window follows the finger: reordering moves the tile's element, which drops pointer capture.
  const camerasRef = useRef(cameras);
  camerasRef.current = cameras;
  const onMoveRef = useRef(onMove);
  onMoveRef.current = onMove;
  useEffect(() => {
    if (!dragging) return;
    const place = (e: PointerEvent) => {
      const from = camerasRef.current.findIndex((c) => c.id === draggingRef.current);
      const to = indexAt(e.clientX, e.clientY);
      if (from >= 0 && to >= 0 && to !== from) onMoveRef.current(from, to);
    };
    const end = (e: PointerEvent) => {
      if (e.type === "pointerup") place(e); // dropped where it was let go
      // after the release's click (if one comes): one that never reaches the grid left the next tap eaten (WEB-27)
      setTimeout(() => (swallowClick.current = false), 0);
      draggingRef.current = null;
      setDragging(null);
    };
    window.addEventListener("pointermove", place);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointermove", place);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, [dragging]);

  const up = () => cancelHold();

  return (
    <section
      ref={grid}
      className={`tiles${editing ? " tiles-editing" : ""}`}
      aria-label={editing ? "Arrange cameras" : "Live cameras"}
      onClickCapture={(e) => {
        if (swallowClick.current || editing) {
          swallowClick.current = false;
          if (!(e.target as HTMLElement).closest(".tile-arrows")) {
            e.preventDefault();
            e.stopPropagation();
          }
        }
      }}
      onContextMenu={(e) => e.preventDefault()} // no link menu on a long press
    >
      {cameras.map((c, i) => (
        <div
          key={c.id}
          data-tile={c.id}
          className={`tile-slot${dragging === c.id ? " tile-dragging" : ""}`}
          onPointerDown={down(c.id)}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={up}
        >
          {render(c, editing)}
          {editing && (
            <div className="tile-arrows">
              <button type="button" aria-label={`Move ${c.name} earlier`} disabled={i === 0} onClick={() => onMove(i, i - 1)}>
                <span aria-hidden="true">‹</span>
              </button>
              <button type="button" aria-label={`Move ${c.name} later`} disabled={i === cameras.length - 1} onClick={() => onMove(i, i + 1)}>
                <span aria-hidden="true">›</span>
              </button>
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

function Tile({
  camera,
  moments,
  kind,
  every,
  editing,
}: {
  camera: Camera;
  moments: Moment[];
  kind: "live" | "snapshots" | null;
  every: TilePrefs["every"];
  editing: boolean;
}) {
  const badge = badgeFor(moments);
  if (editing)
    return (
      <div className="tile">
        <SnapshotTile stream={camera.tile} label={camera.name} everySec={every} privacy={camera.privacy} />
        <span className="tile-link tile-link-static">
          <span className="tile-name">{camera.name}</span>
        </span>
      </div>
    );
  return (
    <div className="tile">
      {kind === "live" && <LiveVideo stream={camera.tile} label={`${camera.name} live`} privacy={camera.privacy} />}
      {kind === "snapshots" && <SnapshotTile stream={camera.tile} label={`${camera.name}, every ${every} seconds`} everySec={every} privacy={camera.privacy} />}
      {kind === null && <div className="live-overlay"><span className="spinner" aria-label="Connecting" /></div>}
      <Link href={`/camera/${encodeURIComponent(camera.id)}`} className="tile-link" aria-label={`Open ${camera.name} live`}>
        {kind === "snapshots" ? (
          <span className="pill pill-still">EVERY {every}s</span>
        ) : (
          <span className="pill">
            <span className="dot" />
            LIVE
          </span>
        )}
        {badge && <span className="badge">{badge}</span>}
        <span className="tile-name">{camera.name}</span>
      </Link>
    </div>
  );
}
