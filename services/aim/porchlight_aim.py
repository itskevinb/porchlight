#!/usr/bin/env python3
"""Porchlight aim: every few minutes, is each camera still pointing where its zones were drawn? (aim_core.py)

- One frame per camera with detection, from go2rtc's frame API (go2rtc already has the stream: no new camera client,
  rule 1), compared with that camera's reference frames.
- State for the app in $STATE_DIRECTORY/aim.json: per camera status (learning / ok / moved / covered / dark / unknown / lost), since, the move
  (shift + affine, normalised), which ignore areas are still overlays (the clock: not shifted with the zones), and
  sharp (ok / blurry / unknown, since, ratio to the look's usual sharpness). Looks are kept in <camera>/looks.npz.
  Reference frames, the latest frame and the first reference (the aim the zones were drawn on) are kept as JPEGs for
  the app's before/after view; privacy areas (zone kind "privacy") are black in those two JPEGs. Features leave
  privacy areas out like ignore areas (computed on the frame as it came, so the black edge never looks like scenery).
- Starting over (a new baseline): when a camera's zones change (redrawn or shifted in the app: the zones define the
  aim), or when the app asks (Keep this aim) by touching /var/lib/porchlight/aim-requests/<camera>.
- Loops on a monotonic sleep (rule 3: nothing re-arms at a wall-clock instant).
"""
from __future__ import annotations

import hashlib
import json
import os
import signal
import threading
import time
import urllib.request
from pathlib import Path

import cv2
import numpy as np

import aim_core as ac

CONFIG = os.environ.get("PORCHLIGHT_CONFIG", "/etc/porchlight/porchlight.json")
STATE = Path(os.environ.get("STATE_DIRECTORY", "/var/lib/porchlight-aim"))
ZONES = Path(os.environ.get("PORCHLIGHT_ZONES", "/var/lib/porchlight/zones.json"))
REQUESTS = Path(os.environ.get("PORCHLIGHT_AIM_REQUESTS", "/var/lib/porchlight/aim-requests"))
METRICS = Path(os.environ.get("PORCHLIGHT_METRICS", "/var/lib/prometheus/node-exporter/porchlight_aim.prom"))
GO2RTC_API = os.environ.get("PORCHLIGHT_GO2RTC_API", "http://127.0.0.1:1984")
EVERY_S = int(os.environ.get("PORCHLIGHT_AIM_EVERY", "300"))
STATUS_CODE = {"ok": 0, "moved": 1, "covered": 2, "learning": 3, "unknown": 4, "dark": 5, "lost": 6}
stop = threading.Event()


def cameras(cfg: dict) -> list[dict]:
    """Cameras with detection: those are the ones with zones (and a detect stream the zones are drawn on)."""
    return [c for c in cfg.get("cameras", []) if (c.get("detect") or {}).get("stream") and c.get("aim", True)]


def camera_zones(camera: str) -> list[dict] | None:
    """The camera's zones; None when zones.json can't be read (skip the check: a read error looked like "zones
    changed" and re-baselined, losing the learned looks and accepting a moved view, PY-15)."""
    try:
        return json.loads(ZONES.read_text()).get("cameras", {}).get(camera, [])
    except FileNotFoundError:
        return []
    except (OSError, ValueError, AttributeError) as e:
        print(f"zones: {e}", flush=True)
        return None


def zones_hash(zones: list[dict]) -> str:
    return hashlib.sha256(json.dumps([z.get("points") for z in zones], sort_keys=True).encode()).hexdigest()[:16]


def masks_of(zones: list[dict], kinds=("mask", "privacy")) -> list[list[tuple[float, float]]]:
    """Areas features stay out of: ignore areas and privacy areas (or only `kinds`)."""
    return [[tuple(p) for p in z.get("points", [])] for z in zones if z.get("kind") in kinds]


def black_out(img: np.ndarray, zones: list[dict]) -> np.ndarray:
    """A copy with the privacy areas black (grown by a pixel), or the picture itself when there are none."""
    polys = [p for p in masks_of(zones, ("privacy",)) if len(p) >= 3]
    if not polys:
        return img
    h, w = img.shape[:2]
    m = np.zeros((h, w), np.uint8)
    for poly in polys:
        cv2.fillPoly(m, [np.array([[round(x * w), round(y * h)] for x, y in poly], np.int32)], 255)
    out = img.copy()
    out[cv2.dilate(m, np.ones((3, 3), np.uint8)) > 0] = 0
    return out


def grab(stream: str) -> np.ndarray | None:
    try:
        with urllib.request.urlopen(f"{GO2RTC_API}/api/frame.jpeg?src={stream}", timeout=20) as r:
            data = r.read()
    except OSError as e:
        print(f"[{stream}] no frame: {e}", flush=True)
        return None
    return cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)


class Camera:
    """One camera: its Aim, persisted to $STATE/<id>/ (references as images; features are recomputed on load)."""

    def __init__(self, cam: dict):
        self.id, self.stream = cam["id"], cam["detect"]["stream"]
        self.dir = STATE / self.id
        (self.dir / "refs").mkdir(parents=True, exist_ok=True)
        self.aim = ac.Aim(self.id)
        self.meta = {"zones": None, "request": 0.0, "still": [], "checked": 0.0}
        self.zones: list[dict] = []  # the last zones read (its privacy areas are blacked out of the saved JPEGs)
        self.load()

    def load(self):
        try:
            st = json.loads((self.dir / "state.json").read_text())
        except (OSError, ValueError):
            return
        a = self.aim
        a.status, a.since, a.shift, a.last_match, a.seq = st["status"], st["since"], st.get("shift"), st.get("last_match", 0), st.get("seq", 0)
        a.sharp, a.sharp_since, a.blur_n, a.sharp_ratio = st.get("sharp", "unknown"), st.get("sharp_since", 0.0), st.get("blur_n", 0), st.get("sharp_ratio")
        try:
            with np.load(self.dir / "looks.npz") as lk:
                a.looks = [ac.Look(t.astype(np.float32), float(u), float(h)) for t, u, h in zip(lk["thumbs"], lk["usual"], lk["last_hit"])]
        except (OSError, ValueError, KeyError):
            a.looks = []  # learned again from the next in-place pictures
        self.meta.update(st.get("meta", {}))
        for r in st.get("refs", []):
            img = cv2.imread(str(self.dir / "refs" / f"{r['id']}.png"), cv2.IMREAD_GRAYSCALE)
            if img is not None:
                a.refs.append(ac.Ref(r["id"], img, r["created"], r["last_hit"]))
        last = cv2.imread(str(self.dir / "last_ok.png"), cv2.IMREAD_GRAYSCALE)
        if last is not None and st.get("last_ok"):  # without the ignore areas the clock's points biased "in place" (PY-19)
            a.last_ok = (st["last_ok"], ac.Features.of(last, ac.mask_for(last.shape, masks_of(camera_zones(self.id) or []))))

    def save(self, latest: np.ndarray | None, last_ok_gray: np.ndarray | None):
        a = self.aim
        keep = {r.id for r in a.refs}
        for f in (self.dir / "refs").glob("*.png"):
            if f.stem not in keep:
                f.unlink(missing_ok=True)
        for r in a.refs:
            f = self.dir / "refs" / f"{r.id}.png"
            if not f.exists():
                cv2.imwrite(str(f), r.gray)
        if a.refs:  # the aim the zones were drawn on, for the app's before/after
            cv2.imwrite(str(self.dir / "baseline.tmp.jpg"), black_out(a.refs[0].gray, self.zones), [cv2.IMWRITE_JPEG_QUALITY, 85])
            os.replace(self.dir / "baseline.tmp.jpg", self.dir / "baseline.jpg")
        if latest is not None:
            cv2.imwrite(str(self.dir / "latest.tmp.jpg"), black_out(latest, self.zones), [cv2.IMWRITE_JPEG_QUALITY, 85])
            os.replace(self.dir / "latest.tmp.jpg", self.dir / "latest.jpg")
        if last_ok_gray is not None:
            cv2.imwrite(str(self.dir / "last_ok.png"), last_ok_gray)
        if a.looks:
            np.savez(self.dir / "looks.tmp.npz", thumbs=np.array([lk.thumb for lk in a.looks], np.float16),
                     usual=np.array([lk.usual for lk in a.looks]), last_hit=np.array([lk.last_hit for lk in a.looks]))
            os.replace(self.dir / "looks.tmp.npz", self.dir / "looks.npz")
        st = {"status": a.status, "since": a.since, "shift": a.shift, "last_match": a.last_match, "seq": a.seq,
              "sharp": a.sharp, "sharp_since": a.sharp_since, "blur_n": a.blur_n, "sharp_ratio": a.sharp_ratio,
              "last_ok": a.last_ok[0] if a.last_ok else None, "meta": self.meta,
              "refs": [{"id": r.id, "created": r.created, "last_hit": r.last_hit} for r in a.refs]}
        tmp = self.dir / "state.tmp.json"
        tmp.write_text(json.dumps(st))
        os.replace(tmp, self.dir / "state.json")

    def check(self, now: float):
        zones = camera_zones(self.id)
        if zones is None:
            return
        self.zones = zones
        masks = masks_of(zones)
        frame = grab(self.stream)
        if frame is None:
            return
        gray = ac.prepare(frame)
        zh = zones_hash(zones)
        req = REQUESTS / self.id
        req_t = req.stat().st_mtime if req.exists() else 0.0
        reason = None
        if not self.aim.refs:
            reason = "first frame"
        elif self.meta["zones"] is not None and zh != self.meta["zones"]:
            reason = "zones changed"
        elif req_t > self.meta["request"]:
            reason = "asked to keep this aim"
        if reason and ac.dark(gray):  # never take a black picture as the aim: wait for light
            reason = None if self.aim.refs else reason
            if not self.aim.refs:
                self.aim.mark_dark(now)
                self.meta["checked"] = now
                self.save(frame, None)
                return
        if reason:
            self.aim.baseline(gray, now, masks)
            self.meta.update(zones=zh, request=req_t, still=[])
            print(f"[{self.id}] new baseline ({reason})", flush=True)
            self.meta["checked"] = now
            self.save(frame, gray)
            return
        before, sharp_before = self.aim.status, self.aim.sharp
        last_ok_t = self.aim.last_ok[0] if self.aim.last_ok else None
        status = self.aim.check(gray, now, masks)  # already prepared: check's prepare leaves it as it is
        if status == "moved" and self.aim.shift and (before != "moved" or not self.meta["still"]):
            base = cv2.imread(str(self.dir / "baseline.jpg"))
            if base is not None:
                # still overlays are ignore areas only: a privacy area covers scenery, which moves with the camera
                ids = [z.get("id") for z in zones if z.get("kind") == "mask"]
                self.meta["still"] = [ids[i] for i in ac.static_masks(base, frame, masks_of(zones, ("mask",)), self.aim.shift["affine"])]
        if status != "moved":
            self.meta["still"] = []
        if self.aim.sharp != sharp_before:
            print(f"[{self.id}] sharpness {sharp_before} -> {self.aim.sharp} (ratio {self.aim.sharp_ratio})", flush=True)
        if status != before:
            extra = f" (shift dx {self.aim.shift['dx']:+.3f} dy {self.aim.shift['dy']:+.3f})" if status == "moved" else ""
            print(f"[{self.id}] {before} -> {status}{extra}", flush=True)
        self.meta["checked"] = now
        new_ok = self.aim.last_ok and self.aim.last_ok[0] != last_ok_t
        self.save(frame, gray if new_ok else None)

    def public(self) -> dict:
        a = self.aim
        return {"status": a.status, "since": a.since, "checked": self.meta["checked"], "shift": a.shift,
                "still": self.meta["still"], "refs": len(a.refs),
                "sharp": {"status": a.sharp, "since": a.sharp_since,
                          "ratio": None if a.sharp_ratio is None else round(a.sharp_ratio, 3)}}


def write_state(cams: list[Camera]):
    out = {"updated": time.time(), "cameras": {c.id: c.public() for c in cams}}
    tmp = STATE / "aim.tmp.json"
    tmp.write_text(json.dumps(out))
    os.replace(tmp, STATE / "aim.json")
    lines = ["# TYPE porchlight_aim_status gauge", "# TYPE porchlight_aim_last_check_timestamp_seconds gauge",
             "# HELP porchlight_aim_status 0 ok, 1 moved, 2 covered, 3 learning, 4 unknown, 5 dark (lights off, no night vision), 6 lost (no reference matched for over a day)",
             "# HELP porchlight_aim_blurry 1 when the picture has been well under its look's usual sharpness on 3 checks in a row",
             "# TYPE porchlight_aim_blurry gauge",
             "# HELP porchlight_aim_sharpness_ratio The latest picture's sharpness against its look's usual (absent: no look to compare with)",
             "# TYPE porchlight_aim_sharpness_ratio gauge"]
    for c in cams:
        lines += [f'porchlight_aim_status{{camera="{c.id}"}} {STATUS_CODE.get(c.aim.status, 4)}',
                  f'porchlight_aim_last_check_timestamp_seconds{{camera="{c.id}"}} {c.meta["checked"]:.0f}',
                  f'porchlight_aim_blurry{{camera="{c.id}"}} {1 if c.aim.sharp == "blurry" else 0}']
        if c.aim.sharp_ratio is not None:
            lines.append(f'porchlight_aim_sharpness_ratio{{camera="{c.id}"}} {c.aim.sharp_ratio:.3f}')
    try:
        t = METRICS.with_suffix(".tmp")
        t.write_text("\n".join(lines) + "\n")
        os.replace(t, METRICS)
    except OSError as e:
        print(f"metrics: {e}", flush=True)


def fingerprint(cfg: dict) -> str:
    return json.dumps(sorted((c["id"], c["detect"]["stream"]) for c in cameras(cfg)))


def main():
    while not os.path.exists(CONFIG):
        time.sleep(2)
    cfg = json.load(open(CONFIG))
    fp = fingerprint(cfg)
    STATE.mkdir(parents=True, exist_ok=True)
    cams = [Camera(c) for c in cameras(cfg)]
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    print(f"checking the aim of {', '.join(c.id for c in cams) or 'no camera'} every {EVERY_S}s", flush=True)
    while not stop.is_set():
        start = time.monotonic()
        for c in cams:
            try:
                c.check(time.time())
            except Exception as e:  # noqa: BLE001 — one camera's trouble mustn't stop the others
                print(f"[{c.id}] check failed: {type(e).__name__}: {e}", flush=True)
        write_state(cams)
        try:
            if fingerprint(json.load(open(CONFIG))) != fp:
                print("cameras changed: restarting", flush=True)
                return
        except (OSError, ValueError):
            pass
        stop.wait(max(5, EVERY_S - (time.monotonic() - start)))


if __name__ == "__main__":
    main()
