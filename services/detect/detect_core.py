"""Pure parts of the Porchlight detector: decoding RF-DETR output, the motion gate and the tracker.

No I/O here, so it is unit-tested on the Mac (test_detect_core.py) without OpenVINO, ffmpeg or cameras.
"""
from __future__ import annotations

import math
import uuid
from dataclasses import dataclass, field

import numpy as np

# COCO's original 91-id map (RF-DETR's label space) → Porchlight classes. Anything else is ignored.
COCO91 = {1: "person", 3: "car", 4: "car", 6: "car", 8: "car", 16: "animal", 17: "cat", 18: "dog", 19: "animal",
          20: "animal", 21: "animal", 23: "animal"}

# Per-class score thresholds (phase 0: RF-DETR Nano's best-F1 for person was 0.40 on our footage).
DEFAULT_THRESHOLDS = {"person": 0.45, "dog": 0.45, "cat": 0.5, "animal": 0.5, "car": 0.5}


@dataclass
class Detection:
    label: str
    score: float
    box: tuple[float, float, float, float]  # normalised x0, y0, x1, y1


def decode(logits: np.ndarray, boxes: np.ndarray, labels: set[str], thresholds: dict[str, float] | None = None,
           k: int = 100) -> list[Detection]:
    """RF-DETR post-processing (same as eval/bench/import_rfdetr.py): sigmoid over the 91-way logits, top-k over
    (query, class), cxcywh → xyxy (normalised). Keeps wanted labels above their threshold, then per-class NMS."""
    thr = {**DEFAULT_THRESHOLDS, **(thresholds or {})}
    prob = 1 / (1 + np.exp(-logits.astype(np.float32)))
    flat = prob.reshape(-1)
    k = min(k, flat.size)
    idx = np.argpartition(-flat, k - 1)[:k]
    idx = idx[np.argsort(-flat[idx])]
    out: list[Detection] = []
    for i in idx:
        q, c = divmod(int(i), prob.shape[1])
        label = COCO91.get(c)
        score = float(flat[i])
        if label is None or label not in labels or score < thr.get(label, 0.5):
            continue
        cx, cy, w, h = (float(v) for v in boxes[q])
        box = (max(0.0, cx - w / 2), max(0.0, cy - h / 2), min(1.0, cx + w / 2), min(1.0, cy + h / 2))
        if box[2] - box[0] < 0.005 or box[3] - box[1] < 0.005:
            continue
        out.append(Detection(label, score, box))
    return nms(out)


def iou(a, b) -> float:
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


def nms(dets: list[Detection], thresh: float = 0.5) -> list[Detection]:
    keep: list[Detection] = []
    for d in sorted(dets, key=lambda d: -d.score):
        if all(k.label != d.label or iou(k.box, d.box) < thresh for k in keep):
            keep.append(d)
    return keep


def point_in_polygon(x: float, y: float, pts) -> bool:
    inside = False
    j = len(pts) - 1
    for i in range(len(pts)):
        xi, yi = pts[i]
        xj, yj = pts[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


EDGE = 1 - 1e-6  # the last point inside a frame of normalised size 1


def zones_for(box, label: str, zones: list[dict]) -> list[str]:
    """Zones (ids) an object is in: its bottom-centre (where it stands) inside the polygon, the zone either has
    no `labels` or lists this one, and the box is at least the zone's `minSize` (fraction of the frame height). The
    size is the depth cue on a low camera: a car in the driveway is about twice as tall as one across the street,
    though both stand in the same strip of the picture. Zones come from the app's zone editor.
    The feet are kept a hair inside the frame: boxes are clipped at 1.0, zones are drawn to the edge, and the ray cast
    counts a point on a polygon's bottom edge as outside, so feet cut off by the frame were in no zone (PY-3)."""
    x, y = min((box[0] + box[2]) / 2, EDGE), min(box[3], EDGE)
    h = box[3] - box[1]
    return [z["id"] for z in zones
            if z.get("kind", "zone") == "zone" and len(z.get("points", [])) >= 3 and (not z.get("labels") or label in z["labels"])
            and h >= float(z.get("minSize") or 0) and point_in_polygon(x, y, z["points"])]


# Zone sensitivity (2026-10-30, the owner: "areas with higher sensitivity when needed"): inside a zone set to high or
# highest, an object counts at a lower score than the camera's bar (fainter or half-hidden people at a gate at night).
# Claude still checks what it finds outdoors, so the extra false ones are hushed, not pushed.
SENSITIVITY_DROP = {"high": 0.15, "highest": 0.25}
SENSITIVE_FLOOR = 0.3


def zone_bar(base: float, zone: dict) -> float:
    """The score an object needs inside this zone (the camera's bar unless the zone is more sensitive)."""
    drop = SENSITIVITY_DROP.get(zone.get("sensitivity") or "normal", 0.0)
    return base if not drop else min(base, max(SENSITIVE_FLOOR, base - drop))  # never above the camera's own bar (PY-20)


def sensitive_thresholds(thresholds: dict[str, float] | None, labels: set[str], zones: list[dict]) -> dict[str, float]:
    """Per-label decode thresholds: the lowest bar any sensitive zone of the camera gives that label (others unchanged).
    decode() runs with these, then keep_sensitive() drops what scored below the camera's bar outside those zones."""
    thr = {**DEFAULT_THRESHOLDS, **(thresholds or {})}
    out = dict(thr)
    for z in zones:
        if z.get("kind", "zone") != "zone" or (z.get("sensitivity") or "normal") == "normal":
            continue
        for label in labels:
            if not z.get("labels") or label in z["labels"]:
                out[label] = min(out.get(label, 0.5), zone_bar(thr.get(label, 0.5), z))
    return out


def keep_sensitive(dets: list[Detection], thresholds: dict[str, float] | None, zones: list[dict]) -> list[Detection]:
    """Detections at the camera's bar, plus lower-scored ones standing in a sensitive zone whose bar they reach."""
    thr = {**DEFAULT_THRESHOLDS, **(thresholds or {})}
    byid = {z["id"]: z for z in zones}
    out = []
    for d in dets:
        base = thr.get(d.label, 0.5)
        if d.score >= base or any(d.score >= zone_bar(base, byid[zid]) for zid in zones_for(d.box, d.label, zones)):
            out.append(d)
    return out


def update_dwell(entered: dict, current, zones: list[dict], now: float) -> set:
    """Track how long an object has been in each zone (`entered`: zone id -> since, mutated). Returns the zones it
    has now stayed in for at least the zone's `dwellSeconds` (0 = at once)."""
    for zid in list(entered):
        if zid not in current:
            del entered[zid]
    for zid in current:
        entered.setdefault(zid, now)
    dwell = {z["id"]: float(z.get("dwellSeconds") or 0) for z in zones}
    return {zid for zid, since in entered.items() if now - since >= dwell.get(zid, 0)}


MASK_KINDS = ("mask", "privacy")  # privacy areas (a neighbour's window) are ignore areas that are also blacked out
# Lines (zone kind "line", 2026-12): alert when something crosses, optionally one way only (toward the door, not along
# the pavement). A line is two points A → B; its `direction` says which crossings count: "both", or "left" / "right" =
# ending up on that side as seen walking from A to B on the picture (y grows downward, so "left" of a line drawn left
# to right is the upper side). Old detectors never look at lines: zones_for, mask_grid and sensitive_thresholds each
# take only their own kind.
LINE_MARGIN = 0.02  # feet within this of the line (frame fraction) are "on it": they never decide a side
LINE_MARGIN_PER_HEIGHT = 0.05  # and a tall (close) box's feet jitter more: at least this share of its height


def line_side(p, a, b) -> float:
    """Signed distance of p from the infinite line through a → b, in frame fractions: < 0 = left, > 0 = right
    (screen coordinates, y down)."""
    dx, dy = b[0] - a[0], b[1] - a[1]
    n = math.hypot(dx, dy)
    return 0.0 if n == 0 else (dx * (p[1] - a[1]) - dy * (p[0] - a[0])) / n


def _segments_cross(p, q, a, b) -> bool:
    """Does p → q cross the segment a → b? p and q are known to be on opposite sides of the line through a, b, so
    only a and b need to be on opposite sides (or on) the line through p, q."""
    da = (q[0] - p[0]) * (a[1] - p[1]) - (q[1] - p[1]) * (a[0] - p[0])
    db = (q[0] - p[0]) * (b[1] - p[1]) - (q[1] - p[1]) * (b[0] - p[0])
    return da * db <= 0


def lines_of(zones: list[dict]) -> list[dict]:
    """The camera's lines (kind "line", exactly 2 points)."""
    return [z for z in zones if z.get("kind") == "line" and len(z.get("points", [])) == 2]


def update_crossings(state: dict, box, label: str, lines: list[dict]) -> set:
    """Lines this object has just crossed the way they count. `state` (line id -> (point, side), mutated) is where its
    feet last stood clearly on one side of each line; (line id, "next") holds a first sighting on the other side, which
    a second one in a row confirms. Feet within the margin of a line are ignored, so standing on it
    and jittering never counts; the path from that last clear point to the new one must pass through the drawn segment
    (walking round its end doesn't count). Feet = bottom-centre of the box, as zones use."""
    x, y = min((box[0] + box[2]) / 2, EDGE), min(box[3], EDGE)
    margin = max(LINE_MARGIN, LINE_MARGIN_PER_HEIGHT * (box[3] - box[1]))
    out = set()
    for ln in lines:
        if ln.get("labels") and label not in ln["labels"]:
            continue
        a, b = ln["points"]
        d = line_side((x, y), a, b)
        if abs(d) < margin:
            continue
        side = -1 if d < 0 else 1
        prev = state.get(ln["id"])
        if prev is None or prev[1] == side:
            state[ln["id"]] = ((x, y), side)
            state.pop((ln["id"], "next"), None)
            continue
        # The other side: it counts once seen on two clear detections in a row, so one frame of a box jittering past
        # the margin never makes a crossing (review 2026-12: a person standing beside a line, box height 0.2,
        # feet jittering ±0.025, "crossed" it)
        nxt = state.get((ln["id"], "next"))
        if nxt is None or nxt[1] != side:
            state[(ln["id"], "next")] = ((x, y), side)
            continue
        state.pop((ln["id"], "next"), None)
        state[ln["id"]] = ((x, y), side)
        if not _segments_cross(prev[0], (x, y), a, b):
            continue
        want = ln.get("direction") or "both"
        if want == "both" or (want == "left") == (side < 0):
            out.add(ln["id"])
    return out


# How a person came and went (2026-12): the app tells someone passing on the street from someone coming to the house by
# how tall they are in the picture and whether they grow (apps/server/src/approach.ts). The detector only keeps the
# measurements: a short path per person track, never a decision.
PATH_POINTS = 12  # points spread over a track: when full, every other one goes and the spacing doubles
PATH_EVERY_S = 0.3  # spacing at first (every detection at 3 a second)
PATH_RECORDS = 60  # "path" records an open track writes freely (one a second at most); after that see TrackPath.due


def wants_path(zones: list[dict]) -> bool:
    """Does this camera have the approach check? An alert zone for people with a minSize says how tall a person at the
    house is (approach.ts `houseSize` reads the same zone). Without one nothing new is written."""
    return any(z.get("kind", "zone") == "zone" and z.get("alert") and float(z.get("minSize") or 0) > 0
               and (not z.get("labels") or "person" in z["labels"]) for z in zones)


class TrackPath:
    """Where a track's feet were and how tall its box was, over time. Points are [seconds since the first, feet x, feet
    y, height]. Kept whatever is thinned: the first ENDS detections, the latest ENDS, and the peak: the two detections
    in a row that were tallest (two, so one bad box is never it), looked for in every detection and not only in the
    spread points, or a few seconds at the door of a long track would be lost (PR 89 review). Between them at most
    PATH_POINTS points spread over the whole track."""

    ENDS = 3

    def __init__(self):
        self.t0: float | None = None
        self.n = 0  # detections so far; each kept point is stored with its number, which orders and dedupes them
        self.ends: list[tuple[int, list[float]]] = []
        self.spread: list[tuple[int, list[float]]] = []
        self.peak: list[tuple[int, list[float]]] = []
        self.recent: list[tuple[int, list[float]]] = []
        self.every = PATH_EVERY_S
        self.told: tuple[float, float, float] | None = None  # time, height and peak in the last record written
        self.records = 0

    def add(self, box, now: float):
        if self.t0 is None:
            self.t0 = now
        self.n += 1
        p = (self.n, [round(now - self.t0, 1), round((box[0] + box[2]) / 2, 3), round(box[3], 3), round(box[3] - box[1], 3)])
        if self.recent and min(self.recent[-1][1][3], p[1][3]) > self.held():
            self.peak = [self.recent[-1], p]
        self.recent = [*self.recent, p][-self.ENDS:]
        if len(self.ends) < self.ENDS:
            self.ends.append(p)
        if not self.spread or p[1][0] - self.spread[-1][1][0] >= self.every - 0.05:
            self.spread.append(p)
            if len(self.spread) > PATH_POINTS:
                self.spread = self.spread[::2]
                self.every *= 2

    def held(self) -> float:
        """The greatest height it had for two detections in a row (0 before the second)."""
        return min(p[1][3] for p in self.peak) if self.peak else 0.0

    def out(self) -> list[list[float]]:
        """The path as it goes in a record."""
        return [p for _, p in sorted({n: p for n, p in (*self.ends, *self.spread, *self.peak, *self.recent)}.items())]

    def tell(self) -> list[list[float]]:
        """out(), noted as written."""
        t, _, _, h = self.recent[-1][1]
        self.told = (t, h, self.held())
        self.records += 1
        return self.out()

    def due(self) -> bool:
        """Is there news for an open track? After a second when its height or its peak changed by a quarter, else each
        time the track has got a quarter older, so a long visit writes ever fewer records. From PATH_RECORDS on a change
        of height waits for a twentieth of the track's age (someone pacing in the street must not use up the records of
        their own walk to the door), a higher peak still goes at once. So each further record needs the track 1/19 older
        or the peak a quarter higher: for one that swings all the time about 150 in 2 hours and 200 in a day (some 80 and
        110 KB of log), and a few more for peaks (none can pass the picture's height)."""
        if self.told is None:
            return False
        t, h, peak = self.told
        since = self.recent[-1][1][0] - t
        if since < 1:
            return False
        a, b = sorted((h, self.recent[-1][1][3]))
        swung = b >= 1.25 * a and (self.records < PATH_RECORDS or since >= (t + since) / 20)
        return swung or self.held() >= 1.25 * peak > 0 or since >= 0.25 * t


def mask_grid(zones: list[dict], w: int = 160, h: int = 90) -> np.ndarray | None:
    """Ignore areas (zones with kind "mask": swaying decorations, the camera's clock; and "privacy" areas) as a w×h
    boolean grid, True = ignored. None when the camera has none."""
    return _polygons_grid([z["points"] for z in zones if z.get("kind") in MASK_KINDS and len(z.get("points", [])) >= 3], w, h)


def privacy_pixels(zones: list[dict], w: int, h: int) -> np.ndarray | None:
    """Privacy areas (kind "privacy") as a w×h boolean grid at a picture's own size, grown by one pixel all round so
    no sliver of the edge shows; True = black it out. None when the camera has none."""
    grid = _polygons_grid([z["points"] for z in zones if z.get("kind") == "privacy" and len(z.get("points", [])) >= 3], w, h)
    if grid is None:
        return None
    grown = grid.copy()
    grown[1:, :] |= grid[:-1, :]
    grown[:-1, :] |= grid[1:, :]
    grown[:, 1:] |= grid[:, :-1]
    grown[:, :-1] |= grid[:, 1:]
    return grown


def black_out(img: np.ndarray, pixels: np.ndarray | None) -> np.ndarray:
    """The picture with the privacy pixels black: a copy (the decoder's frames are read-only views), or the picture
    itself when there is nothing to hide. A grid of another size is scaled to the picture first."""
    if pixels is None:
        return img
    h, w = img.shape[:2]
    if pixels.shape != (h, w):
        ys = (np.arange(h) * pixels.shape[0] // h)[:, None]
        xs = (np.arange(w) * pixels.shape[1] // w)[None, :]
        pixels = pixels[ys, xs]
    out = img.copy()
    out[pixels] = 0
    return out


def _polygons_grid(masks: list, w: int, h: int) -> np.ndarray | None:
    if not masks:
        return None
    xs = (np.arange(w) + 0.5) / w
    ys = (np.arange(h) + 0.5) / h
    px, py = np.meshgrid(xs, ys)
    grid = np.zeros((h, w), bool)
    for pts in masks:
        inside = np.zeros((h, w), bool)
        j = len(pts) - 1
        for i in range(len(pts)):
            (xi, yi), (xj, yj) = pts[i], pts[j]
            if yi != yj:
                cross = ((yi > py) != (yj > py)) & (px < (xj - xi) * (py - yi) / (yj - yi) + xi)
                inside ^= cross
            j = i
        grid |= inside
    return grid


def masked_fraction(box, grid: np.ndarray | None) -> float:
    """How much of a box lies in ignore areas (0..1)."""
    if grid is None:
        return 0.0
    h, w = grid.shape
    x0, x1 = int(box[0] * w), max(int(box[0] * w) + 1, int(round(box[2] * w)))
    y0, y1 = int(box[1] * h), max(int(box[1] * h) + 1, int(round(box[3] * h)))
    cell = grid[max(0, y0):min(h, y1), max(0, x0):min(w, x1)]
    return float(cell.mean()) if cell.size else 0.0


class MotionGate:
    """Running-average frame difference on a small grey copy. True when more than `min_fraction` of the pixels outside
    the ignore areas changed."""

    def __init__(self, min_fraction: float = 0.002, alpha: float = 0.05, delta: int = 25):
        self.bg: np.ndarray | None = None
        self.min_fraction, self.alpha, self.delta = min_fraction, alpha, delta

    def update(self, grey_small: np.ndarray, ignore: np.ndarray | None = None) -> bool:
        g = grey_small.astype(np.float32)
        if self.bg is None or self.bg.shape != g.shape:
            self.bg = g
            return False
        moving = np.abs(g - self.bg) > self.delta
        self.bg = (1 - self.alpha) * self.bg + self.alpha * g
        if ignore is not None and ignore.shape == moving.shape:
            keep = ~ignore
            return bool(keep.any() and (moving & keep).sum() / keep.sum() > self.min_fraction)
        return bool(moving.mean() > self.min_fraction)


def _centre(b) -> tuple[float, float]:
    return ((b[0] + b[2]) / 2, (b[1] + b[3]) / 2)


@dataclass
class Track:
    label: str
    box: tuple[float, float, float, float]
    first: float
    last: float
    hits: int = 1
    best_score: float = 0.0
    best_box: tuple[float, float, float, float] = (0, 0, 0, 0)
    best_at: float = 0.0
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    confirmed_at: float | None = None
    anchor: tuple[float, float] | None = None  # centre when it last moved
    still_since: float | None = None
    stationary: bool = False
    event_open: bool = False
    zones: set = field(default_factory=set)  # every zone it has been in
    current: frozenset = frozenset()  # zones it is in now (occupancy sensors)
    entered: dict = field(default_factory=dict)  # zone id -> when it last entered (dwell)
    dwelled: set = field(default_factory=set)  # zones it has stayed in long enough (alert zones with dwellSeconds)
    crossed: set = field(default_factory=set)  # lines it crossed the way they count
    sides: dict = field(default_factory=dict)  # line id -> (feet, side) where it last stood clearly off the line
    path: TrackPath = field(default_factory=TrackPath)  # where it stood and how tall it was, over this event

    @property
    def centre(self) -> tuple[float, float]:
        return _centre(self.box)


@dataclass
class TrackEvent:
    kind: str  # "start" | "end"
    track: Track
    at: float


class Tracker:
    """Greedy IoU tracker per label.

    - Detections join a track by box overlap, else by being the nearest same-label box within `match_reach` × the
      track's size (fast movers).
    - A track becomes an event after `confirm_hits` detections (filters one-frame flukes).
    - It ends `lost_after` seconds after its last detection.
    - A track whose centre stays within `still_radius` (fraction of the frame) for `still_after` seconds becomes
      stationary: its event ends, and it stays silent (a parked car) until it moves again, which starts a new event.
    """

    def __init__(self, confirm_hits=3, lost_after=6.0, match_iou=0.3, still_radius=0.02, still_after=45.0,
                 stationary_lost_after=60.0, match_reach=1.5, ghost_ttl=1800.0):
        self.tracks: list[Track] = []
        self.confirm_hits, self.lost_after, self.match_iou = confirm_hits, lost_after, match_iou
        self.match_reach = match_reach
        self.ghosts: list[Track] = []  # stationary tracks lost recently, so a found-again parked car stays parked
        self.ghost_ttl = ghost_ttl
        # Stationary tracks are only re-checked by the detector's keepalive (every ~10 s, no motion), so they must
        # outlive that, or a parked car / wall poster is forgotten, rediscovered and re-reported every cycle.
        self.stationary_lost_after = stationary_lost_after
        self.still_radius, self.still_after = still_radius, still_after

    def update(self, dets: list[Detection], now: float) -> list[TrackEvent]:
        events: list[TrackEvent] = []
        unmatched = list(dets)
        waiting = sorted(self.tracks, key=lambda t: -t.hits)
        # Pass 1: box overlap.
        for t in list(waiting):
            best, best_iou = None, self.match_iou
            for d in unmatched:
                if d.label == t.label:
                    o = iou(t.box, d.box)
                    if o >= best_iou:
                        best, best_iou = d, o
            if best is not None:
                unmatched.remove(best)
                waiting.remove(t)
                events += self._assign(t, best, now)
        # Pass 2: a dog crossing the room at 3 detections/s jumps further than its own width between frames, so the
        # boxes don't overlap and every jump used to start a new event. Take the nearest same-label box within
        # `match_reach` of the track's size instead. Parked things don't jump: a stationary track is found again only
        # by overlap, so a car passing on the street can't take over the parked car's track (PY-7).
        for t in waiting:
            if t.stationary:
                continue
            reach = self.match_reach * max(t.box[2] - t.box[0], t.box[3] - t.box[1]) + 0.02
            best, best_d = None, reach
            for d in unmatched:
                if d.label == t.label:
                    dc = math.hypot(*(a - b for a, b in zip(t.centre, _centre(d.box))))
                    if dc <= best_d:
                        best, best_d = d, dc
            if best is not None:
                unmatched.remove(best)
                events += self._assign(t, best, now)
        for d in unmatched:
            t = Track(d.label, d.box, first=now, last=now, best_score=d.score, best_box=d.box, best_at=now)
            t.anchor = t.centre
            t.still_since = now
            t.path.add(d.box, now)
            ghost = self._ghost(d, now)
            if ghost is not None:
                # a parked car (or a poster) that was lost for a while and found again in the same spot: still parked,
                # not a new arrival. It stays silent until it moves.
                t.stationary, t.confirmed_at, t.still_since = True, now, now - self.still_after
                t.zones, t.dwelled = set(ghost.zones), set(ghost.dwelled)
            self.tracks.append(t)
        gone = [t for t in self.tracks
                if now - t.last > (self.stationary_lost_after if t.stationary else self.lost_after)]
        for t in gone:
            if t.event_open:
                t.event_open = False
                events.append(TrackEvent("end", t, t.last))
            if t.stationary:
                self.ghosts.append(t)
            self.tracks.remove(t)
        self.ghosts = [g for g in self.ghosts if now - g.last <= self.ghost_ttl]
        return events

    def _ghost(self, d: Detection, now: float):
        """A recently lost stationary track this detection sits on (same label, boxes overlap ≥ 0.5)."""
        for g in self.ghosts:
            if g.label == d.label and now - g.last <= self.ghost_ttl and iou(g.box, d.box) >= 0.5:
                self.ghosts.remove(g)
                return g
        return None

    def _assign(self, t: Track, d: Detection, now: float) -> list[TrackEvent]:
        t.box, t.last, t.hits = d.box, now, t.hits + 1
        events = self._movement(t, now)  # first: a drive-off starts a new event, whose best frame this one can be
        t.path.add(d.box, now)
        if d.score > t.best_score:
            t.best_score, t.best_box, t.best_at = d.score, d.box, now
        if t.confirmed_at is None and t.hits >= self.confirm_hits:
            t.confirmed_at = now
            if not t.stationary:
                t.event_open = True
                events.append(TrackEvent("start", t, now))
        return events

    def _movement(self, t: Track, now: float) -> list[TrackEvent]:
        cx, cy = t.centre
        ax, ay = t.anchor or (cx, cy)
        if math.hypot(cx - ax, cy - ay) > self.still_radius:
            t.anchor, t.still_since = (cx, cy), now
            if t.stationary:  # parked thing drives off: a new event
                t.stationary = False
                t.first, t.hits, t.best_score = now, 1, 0.0
                t.confirmed_at = None
                t.id = uuid.uuid4().hex[:12]
                t.path = TrackPath()  # the path is this event's, not the parked spot's
                t.crossed = set()  # a crossing belongs to the event it happened in; the parked spot is kept (sides)
                # so do its zones and dwell: the new event earns them again (the zone loop re-tags it this frame, and
                # an alert zone's dwellSeconds counts from now), or a car pulling out of the driveway was an alert as
                # soon as it was confirmed (PY-6, public review 5.5)
                t.zones, t.dwelled, t.entered, t.current = set(), set(), {}, frozenset()
            return []
        if not t.stationary and t.still_since is not None and now - t.still_since >= self.still_after:
            t.stationary = True
            if t.event_open:
                t.event_open = False
                return [TrackEvent("end", t, now)]
        return []

    def close_all(self) -> list[TrackEvent]:
        events = [TrackEvent("end", t, t.last) for t in self.tracks if t.event_open]
        for e in events:
            e.track.event_open = False
        # a parked car is still parked after a decoder drop (every go2rtc restart): keep it as a ghost, like a track
        # lost by update(), so it isn't a new arrival once the decoder is back (PY-4)
        self.ghosts += [t for t in self.tracks if t.stationary]
        self.tracks.clear()
        return events

    def ghost_state(self) -> list[dict]:
        """The ghosts as plain data, kept across a detector restart."""
        return [{"label": g.label, "box": list(g.box), "last": g.last, "zones": sorted(g.zones),
                 "dwelled": sorted(g.dwelled)} for g in self.ghosts]

    def load_ghosts(self, state, now: float) -> int:
        """Ghosts the last run kept, those lost less than ghost_ttl ago. Anything malformed is skipped."""
        n = 0
        for g in state if isinstance(state, list) else []:
            try:
                last = float(g["last"])
                box = tuple(float(v) for v in g["box"])
                if len(box) != 4 or not 0 <= now - last <= self.ghost_ttl:
                    continue
                t = Track(str(g["label"]), box, first=last, last=last, stationary=True)
                t.zones, t.dwelled = set(map(str, g.get("zones") or [])), set(map(str, g.get("dwelled") or []))
            except (KeyError, TypeError, ValueError, AttributeError):
                continue
            self.ghosts.append(t)
            n += 1
        return n

    def active(self) -> bool:
        """Anything being followed that isn't parked: keep detecting even without motion."""
        return any(not t.stationary for t in self.tracks)
