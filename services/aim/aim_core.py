"""Camera moved / covered check (pure, unit-tested; I/O is in porchlight_aim.py).

Zones are fractions of the picture, so a camera that gets bumped or re-aimed leaves every zone behind (2026-10-16:
the porch camera was tilted and the scene moved up 19%; nobody noticed until zones misbehaved). Every few minutes one
frame per camera is compared with reference frames of the same camera:

- Match: ORB features + RANSAC similarity (shift, scale, rotation). A reference "matches" when at least MIN_INLIERS
  points agree. On the porch's recordings (2026-10-15..18) day frames agreed on 90-590 points, dawn 15-46, while a
  night (infrared) frame against a day reference never got past 12: different lighting is a different look.
- In place: a reference matches with a shift under 2% (and scale/rotation about the same).
- Moved: a reference matches on 20+ points with a shift of 6% or more (or scale/rotation off) on two checks in a row, agreeing
  within 2%. The re-aim measured -0.19 in y on every matched frame after it.
- Covered: almost no edges or detail (a hand, tape, a bag, a lens turned to a wall) on three checks in a row.
- New looks are learned by chaining: a frame no reference matches, but that matches the last in-place frame (minutes
  earlier) with no shift, becomes a reference too (dusk, porch light on, infrared). After a real move nothing chains,
  because the new view doesn't line up with the old one. Features inside ignore areas are left out (decorations sway;
  the camera's own clock never moves), and ignore areas showing a still overlay are reported so they aren't shifted.
- Blurry: the picture's sharpness (its strongest edges against its contrast, outside ignore areas) well under what that
  camera usually shows in the same look (a dirty, wet or fogged lens, or focus knocked off). Compared per reference
  look, because a camera's own looks differ: the porch at 2 AM is soft from window glare every night. Judged only on
  lit, uncovered pictures, on BLUR_CHECKS checks in a row.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import cv2
import numpy as np

WIDTH = 640
MIN_INLIERS = 15
OK_SHIFT = 0.02
MOVED_SHIFT = 0.06  # 0.04 once fired on a dim 4 AM frame (a poor match); the re-aim was 0.19
MOVED_INLIERS = 20  # a move must be seen on this many agreeing points, both checks
AGREE = 0.02
MOVED_SCALE = 0.04
MOVED_ROT = 3.0  # degrees
COVER_EDGES = 0.015
COVER_STD = 6.0
COVER_CHECKS = 3
# Dark: lights off in front of a camera without night vision (the wall panels: mean ~1, top 1% of pixels ≤ 7 at
# night on 2026-10-18, which the first version called covered and alerted on every evening). Infrared cameras at night
# read 57-81, so they never look dark. A dark picture is neither covered nor moved: the check waits for light.
DARK_MEAN = 12.0
DARK_P99 = 40.0
MAX_REFS = 16
CHAIN_SECONDS = 20 * 60
# Lost: a move so big no reference matches (knocked 30°, swung at the sky) used to stay "ok" forever (PY-11). Lit
# pictures that match nothing for over a day (a first night on infrared may not chain, so not sooner), on
# LOST_CHECKS checks in a row.
LOST_SECONDS = 26 * 3600
LOST_CHECKS = 3
# Blurry, measured 2026-11-27 on 4 days of recordings (11-24..27) replayed at the 5-min cadence: porch (day, porch light,
# window glare at night), back yard (day + infrared) and kitchen. Sharpness = 99th percentile of the Sobel gradient / the
# picture's standard deviation; it differs per look (porch 5.5 in the 2 AM glare, 8-11 by day), so each look keeps its
# own usual value. Real pictures against their look: 0 blurry calls in 2,379 checks; the lowest ratio held for 3 checks
# in a row was 0.72 (porch), 0.90 (back yard), 0.87 (kitchen). A lens blur of sigma 1 px at 640 px (the clean picture
# blurred, sensor noise and compression put back) reads 0.53-0.57 and was called blurry at the 3rd check (15 min) by
# day, under the porch light, at dusk and on infrared; the porch's 2 AM glare look needs sigma 1.5. Sigma 0.7 isn't
# caught; sigma 2 at night reads as covered.
BLUR_RATIO = 0.65
BLUR_CHECKS = 3
# A look's usual sharpness follows the camera by SHARP_FOLLOW of the gap per in-place check, and only from pictures at
# LEARN_RATIO of it or better: a lens fogging over an hour moves its own bar a few % at most
SHARP_FOLLOW = 0.02
LEARN_RATIO = 0.8
LOOK_SIZE = (48, 27)
LOOK_MIN = 0.8  # the same look: this correlation of the blurred thumbnails (blur-proof)
MAX_LOOKS = 24


def prepare(img: np.ndarray) -> np.ndarray:
    """Grayscale at WIDTH px wide (any input: BGR or gray, any size)."""
    if img.ndim == 3:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    h, w = img.shape
    return cv2.resize(img, (WIDTH, max(1, round(WIDTH * h / w))), interpolation=cv2.INTER_AREA)


def mask_for(shape, masks: list[list[tuple[float, float]]]) -> np.ndarray:
    """255 where features may be used: everything but the ignore areas (polygons in 0..1 fractions)."""
    h, w = shape
    m = np.full((h, w), 255, np.uint8)
    for poly in masks:
        pts = np.array([[round(x * w), round(y * h)] for x, y in poly], np.int32)
        if len(pts) >= 3:
            cv2.fillPoly(m, [pts], 0)
    return m


_orb = cv2.ORB_create(1500)
_bf = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=True)


@dataclass
class Features:
    kp: list
    des: np.ndarray | None
    shape: tuple

    @staticmethod
    def of(gray: np.ndarray, mask: np.ndarray | None = None) -> "Features":
        kp, des = _orb.detectAndCompute(gray, mask)
        return Features(kp, des, gray.shape)


@dataclass
class Match:
    inliers: int
    dx: float  # fraction of the width; + = the scene moved right in the picture
    dy: float  # fraction of the height; + = moved down
    scale: float
    rot: float  # degrees
    affine: np.ndarray | None = None  # 2x3, reference pixels → current pixels

    @property
    def shift(self) -> float:
        return max(abs(self.dx), abs(self.dy))

    def in_place(self) -> bool:
        return self.shift < OK_SHIFT and abs(self.scale - 1) < MOVED_SCALE / 2 and abs(self.rot) < MOVED_ROT / 2

    def moved(self) -> bool:
        return self.inliers >= MOVED_INLIERS and (self.shift >= MOVED_SHIFT or abs(self.scale - 1) >= MOVED_SCALE or abs(self.rot) >= MOVED_ROT)


def match(ref: Features, cur: Features) -> Match | None:
    """How the scene moved from `ref` to `cur`, or None when they don't share enough points."""
    if ref.des is None or cur.des is None or len(ref.kp) < 8 or len(cur.kp) < 8:
        return None
    pairs = _bf.match(ref.des, cur.des)
    if len(pairs) < 8:
        return None
    src = np.float32([ref.kp[p.queryIdx].pt for p in pairs])
    dst = np.float32([cur.kp[p.trainIdx].pt for p in pairs])
    a, inl = cv2.estimateAffinePartial2D(src, dst, method=cv2.RANSAC, ransacReprojThreshold=4)
    if a is None:
        return None
    n = int(inl.sum())
    if n < MIN_INLIERS:
        return None
    h, w = cur.shape
    scale = float(np.hypot(a[0, 0], a[1, 0]))
    return Match(n, float(a[0, 2] / w), float(a[1, 2] / h), scale, float(np.degrees(np.arctan2(a[1, 0], a[0, 0]))), a)


def dark(gray: np.ndarray) -> bool:
    return float(gray.mean()) < DARK_MEAN and float(np.percentile(gray, 99)) < DARK_P99


def sharpness(gray: np.ndarray, mask: np.ndarray | None = None) -> float:
    """How crisp the picture's strongest edges are against its contrast: noise barely moves it, blur halves it."""
    g = gray.astype(np.float32)
    mag = cv2.magnitude(cv2.Sobel(g, cv2.CV_32F, 1, 0), cv2.Sobel(g, cv2.CV_32F, 0, 1))
    if mask is not None:
        sel = mask > 0
        if sel.sum() > 1000:
            mag, g = mag[sel], g[sel]
    return float(np.percentile(mag, 99) / max(float(g.std()), 1.0))


def look(gray: np.ndarray, mask: np.ndarray | None = None) -> np.ndarray:
    """A tiny, normalised thumbnail: the same for a sharp and a blurred picture of the same scene and lighting."""
    g = gray.astype(np.float32)
    if mask is not None and (mask > 0).any():
        g = np.where(mask > 0, g, float(g[mask > 0].mean()))
    t = cv2.resize(cv2.GaussianBlur(g, (0, 0), 6), LOOK_SIZE, interpolation=cv2.INTER_AREA).ravel()
    return (t - t.mean()) / max(float(t.std()), 1e-3)


def covered(gray: np.ndarray) -> bool:
    edges = float((cv2.Canny(gray, 60, 150) > 0).mean())
    return edges < COVER_EDGES or float(gray.std()) < COVER_STD


@dataclass
class Ref:
    id: str
    gray: np.ndarray
    created: float
    last_hit: float
    feats: Features | None = None


@dataclass
class Look:
    """One way the camera's picture looks (daylight, porch light on, window glare at 2 AM) and how sharp it usually is
    then. Learned from pictures that are in place, separately from the references (those are about features)."""
    thumb: np.ndarray  # look(): normalised, blur-proof thumbnail
    usual: float  # the look's usual sharpness, following the camera slowly
    last_hit: float


@dataclass
class Aim:
    """One camera's references and state. `check` takes a frame (and the ignore areas) and returns the state."""

    camera: str
    refs: list[Ref] = field(default_factory=list)
    status: str = "learning"  # learning | ok | moved | covered | dark | unknown | lost
    since: float = 0.0
    shift: dict | None = None  # the move, when moved: dx, dy, scale, rot, affine (normalised coordinates)
    pending: Match | None = None  # a first moved-looking check, waiting for a second
    covered_n: int = 0
    unmatched_n: int = 0  # lit checks in a row that matched nothing
    last_ok: tuple[float, Features] | None = None  # time and features of the latest in-place frame
    last_match: float = 0.0  # the last time any reference matched
    seq: int = 0
    sharp: str = "unknown"  # ok | blurry | unknown (no look to compare with yet)
    sharp_since: float = 0.0
    sharp_ratio: float | None = None  # the latest picture's sharpness / its look's usual
    blur_n: int = 0
    looks: list[Look] = field(default_factory=list)

    def baseline(self, gray: np.ndarray, t: float, masks=()):
        """Start over from this frame (first run, zones redrawn, or an admin kept a new aim)."""
        self.refs, self.pending, self.covered_n, self.unmatched_n, self.shift = [], None, 0, 0, None
        self.blur_n, self.sharp_ratio, self.looks = 0, None, []
        self._set_sharp("unknown", t)
        mask = mask_for(gray.shape, list(masks))
        self._learn(None, sharpness(gray, mask), look(gray, mask), t)
        self._add(gray, t, masks)
        self.last_ok = (t, Features.of(gray, mask_for(gray.shape, list(masks))))
        self.last_match = t
        self._set("ok", t)

    def _add(self, gray, t, masks):
        self.seq += 1
        ref = Ref(f"{int(t)}-{self.seq}", gray, t, t)
        ref.feats = Features.of(gray, mask_for(gray.shape, list(masks)))
        self.refs.append(ref)
        if len(self.refs) > MAX_REFS:  # forget the look matched least recently (not the first: it's the aim the zones were drawn on)
            self.refs.remove(min(self.refs[1:], key=lambda r: r.last_hit))
        return ref

    def mark_dark(self, t: float):
        """No reference yet and the picture is black: wait for light (the service's first-frame path)."""
        self._set("dark", t)

    def _set(self, status, t):
        if status != self.status:
            self.status, self.since = status, t

    def check(self, frame: np.ndarray, t: float, masks=()) -> str:
        gray = prepare(frame)
        if dark(gray):  # lights off, no night vision: nothing to judge (a move already seen stays reported)
            self.covered_n, self.pending = 0, None
            if self.status not in ("moved", "lost"):
                self._set("dark", t)
            return self.status
        if not self.refs:
            self.baseline(gray, t, masks)
            return self.status
        if covered(gray):
            self.covered_n += 1
            if self.covered_n >= COVER_CHECKS:
                self._set("covered", t)
            return self.status
        self.covered_n = 0
        mask = mask_for(gray.shape, list(masks))
        thumb, sharp = look(gray, mask), sharpness(gray, mask)
        seen = self._sharpness(thumb, sharp, t)
        blurry_now = seen is not None and self.blur_n > 0
        cur = Features.of(gray, mask)
        best, best_ref = None, None
        for r in self.refs:
            if r.feats is None:
                r.feats = Features.of(r.gray, mask_for(r.gray.shape, list(masks)))
            m = match(r.feats, cur)
            if m and (best is None or m.inliers > best.inliers):
                best, best_ref = m, r
        if best is not None:
            self.last_match, self.unmatched_n = t, 0
            best_ref.last_hit = t
            if best.in_place():
                self.pending = None
                self.last_ok = (t, cur)
                if not blurry_now:
                    self._learn(seen, sharp, thumb, t)
                if self.status != "moved" or best_ref is self.refs[0] or best_ref.created < self.since:
                    self._set("ok", t)
                    self.shift = None
            elif best.moved():
                p = self.pending
                if self.status == "moved" or (p and abs(p.dx - best.dx) < AGREE and abs(p.dy - best.dy) < AGREE):
                    self._set("moved", t)
                    # the reading with the most agreeing points: poor matches (people in frame) wobble by several %
                    if not self.shift or best.inliers > self.shift["inliers"]:
                        self.shift = self._describe(best, gray.shape)
                    self.pending = None
                else:
                    self.pending = best
            return self.status
        # No reference matches: a new lighting look if it chains from the last in-place frame, else unknown.
        # (never from a blurry picture: a fogged lens mustn't become a look of its own)
        if self.last_ok and t - self.last_ok[0] <= CHAIN_SECONDS and not blurry_now:
            m = match(self.last_ok[1], cur)
            if m and m.in_place():
                self._add(gray, t, masks)
                self._learn(seen, sharp, thumb, t)
                self.last_ok = (t, cur)
                self.last_match, self.unmatched_n = t, 0
                if self.status in ("learning", "covered", "unknown", "dark"):
                    self._set("ok", t)
                return self.status
        self.unmatched_n += 1
        self.pending = None  # "two moved checks in a row": one that matched nothing breaks the row (PY-17)
        if self.status != "moved" and self.unmatched_n >= LOST_CHECKS and t - self.last_match >= LOST_SECONDS:
            self._set("lost", t)
        elif self.status in ("covered", "dark"):
            self._set("unknown", t)
        return self.status

    def _sharpness(self, thumb: np.ndarray, sharp: float, t: float) -> Look | None:
        """Compare the picture's sharpness with its look's usual: blurry after BLUR_CHECKS checks in a row under
        BLUR_RATIO, sharp again at the first check above it. Returns the look (None: no look like it yet)."""
        best, best_c = None, LOOK_MIN
        for lk in self.looks:
            c = float(np.dot(lk.thumb, thumb)) / thumb.size
            if c >= best_c:
                best, best_c = lk, c
        if best is None:  # a new lighting, or the camera moved: nothing to compare with (a blurry run neither grows nor ends)
            self.sharp_ratio = None
            if self.sharp == "ok":
                self._set_sharp("unknown", t)
            return None
        best.last_hit = t
        self.sharp_ratio = sharp / max(best.usual, 1e-3)
        if self.sharp_ratio < BLUR_RATIO:
            self.blur_n += 1
            if self.blur_n >= BLUR_CHECKS:
                self._set_sharp("blurry", t)
            return best
        self.blur_n = 0
        self._set_sharp("ok", t)
        return best

    def _learn(self, seen: Look | None, sharp: float, thumb: np.ndarray, t: float):
        """An in-place picture that isn't blurry: its look follows it slowly, or it starts a new look."""
        if seen is not None:
            if sharp >= LEARN_RATIO * seen.usual:
                seen.usual += SHARP_FOLLOW * (sharp - seen.usual)
            return
        if self.sharp == "blurry" or self.blur_n:  # a blurred picture at dusk must not become dusk's usual (replay)
            return
        self.looks.append(Look(thumb.astype(np.float32), sharp, t))
        if len(self.looks) > MAX_LOOKS:
            self.looks.remove(min(self.looks, key=lambda lk: lk.last_hit))

    def _set_sharp(self, status: str, t: float):
        if status != self.sharp:
            self.sharp, self.sharp_since = status, t

    @staticmethod
    def _describe(m: Match, shape) -> dict:
        h, w = shape
        a = m.affine.copy()
        # normalised: x' = (a00*x*w + a01*y*h + a02)/w ...
        norm = np.array([[a[0, 0], a[0, 1] * h / w, a[0, 2] / w], [a[1, 0] * w / h, a[1, 1], a[1, 2] / h]])
        return {"dx": round(m.dx, 4), "dy": round(m.dy, 4), "scale": round(m.scale, 4), "rot": round(m.rot, 2),
                "inliers": m.inliers, "affine": [[round(float(v), 6) for v in row] for row in norm]}


def static_masks(ref_img: np.ndarray, cur_img: np.ndarray, masks: list[list[tuple[float, float]]], affine=None) -> list[int]:
    """Indexes of ignore areas that hold a still overlay (the camera's clock): their edges line up better where they
    were than where the camera's move (`affine`, normalised ref → current) would have taken them. Those stay put when
    zones are shifted. Edges, not ORB points: ORB skips a 31 px border, exactly where camera clocks live. Comparing
    both placements matters: a plain sheet's loose edges overlapped by chance on a real porch."""
    def gray(img):
        g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img
        return cv2.resize(g, (1280, round(1280 * g.shape[0] / g.shape[1])), interpolation=cv2.INTER_AREA)
    a = gray(ref_img)
    h, w = a.shape
    b = cv2.resize(gray(cur_img), (w, h))
    kernel = np.ones((3, 3), np.uint8)
    ea = cv2.Canny(a, 60, 150) > 0
    eb = cv2.dilate(cv2.Canny(b, 60, 150), kernel) > 0
    moved = None
    if affine is not None:  # current edges brought back to where the scene was in the reference
        n = np.asarray(affine, np.float64)
        px = np.array([[n[0, 0], n[0, 1] * w / h, n[0, 2] * w], [n[1, 0] * h / w, n[1, 1], n[1, 2] * h]])
        back = cv2.warpAffine(cv2.Canny(b, 60, 150), cv2.invertAffineTransform(px), (w, h))
        moved = cv2.dilate(back, kernel) > 0
    out = []
    for i, poly in enumerate(masks):
        if len(poly) < 3:
            continue
        inside = mask_for(a.shape, [poly]) == 0
        n_edges = int((ea & inside).sum())
        if n_edges < 30:
            continue
        here = (ea & eb & inside).sum() / n_edges
        there = (ea & moved & inside).sum() / n_edges if moved is not None else 0.0
        if here >= 0.6 and here > there + 0.2:
            out.append(i)
    return out
