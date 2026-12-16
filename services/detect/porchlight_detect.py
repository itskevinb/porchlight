#!/usr/bin/env python3
"""Porchlight detector (phase 3): RF-DETR Nano INT8 on the Iris Xe, one process for all cameras.

Per camera (cameras with `detect` in /etc/porchlight/porchlight.json):
  ffmpeg (supervised here: restarted on exit or stall, with backoff) decodes the go2rtc restream to small RGB frames
  → MotionGate → when something moves (or a track is active, or every KEEPALIVE_S) run the model, at most
  `detect.maxFps` per camera → Tracker → events.

Events (JSON lines, one file per UTC day) and snapshots live under $STATE_DIRECTORY (/var/lib/porchlight-detect):
  events/YYYY-MM-DD.jsonl   {"type": "start"|"end", "id", "camera", "label", "start", "end", "score", "box", ...}
  (plus "zones" records while a track is open; "crossed": [line ids] once it crossed a line the way it counts)
  {"type": "path", "id", ..., "at", "path": [[seconds, feet x, feet y, height], ...], "held": height} while a person is
  followed on a camera with the approach check (detect_core wants_path; "held": the greatest height two detections in a
  row had, 0 before the second); their start and end records carry both too
  snapshots/YYYY-MM-DD/<id>.jpg (frame with the box drawn), <id>-crop.jpg and <id>-thumb.jpg, written when the
  event starts (so the verifier and phone alerts don't wait for it to end) and rewritten with the best frame at the end.
  Privacy areas (zone kind "privacy") are black in the frames the model sees, so in every one of these pictures.
Zones: $PORCHLIGHT_ZONES (written by the app's zone editor), re-read when it changes.
Pause: $PORCHLIGHT_PAUSE (the app's pause.json): a camera paused while its people are home isn't decoded at all.
Metrics: node-exporter textfile porchlight_detect.prom.
"""
from __future__ import annotations

import json
import os
import platform
import shutil
import signal
import subprocess
import threading
import time
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np
import openvino as ov

from detect_core import (DEFAULT_THRESHOLDS, MotionGate, Tracker, black_out, decode, keep_sensitive, lines_of, mask_grid,
                         masked_fraction, privacy_pixels, sensitive_thresholds, update_crossings, update_dwell, wants_path, zones_for)

CONFIG = os.environ.get("PORCHLIGHT_CONFIG", "/etc/porchlight/porchlight.json")
STATE = Path(os.environ.get("STATE_DIRECTORY", "/var/lib/porchlight-detect"))
MODEL = os.environ.get("PORCHLIGHT_MODEL", "/opt/porchlight-models/rfdetr-nano-int8.xml")
ZONES = Path(os.environ.get("PORCHLIGHT_ZONES", "/var/lib/porchlight/zones.json"))
PAUSE = Path(os.environ.get("PORCHLIGHT_PAUSE", "/var/lib/porchlight/pause.json"))
PAUSE_STALE_S = 180  # same as the app's pause.ts STALE_S: an old file pauses nothing (a dead app means record)
METRICS = Path(os.environ.get("PORCHLIGHT_METRICS", "/var/lib/prometheus/node-exporter/porchlight_detect.prom"))
GO2RTC_RTSP = os.environ.get("PORCHLIGHT_GO2RTC_RTSP", "rtsp://127.0.0.1:8554/")
# Containers (no systemd to restart us when cameras change): watch the config and exit on a change that matters to us;
# the container's restart policy brings us back with the new cameras.
WATCH_CONFIG = os.environ.get("PORCHLIGHT_EXIT_ON_CONFIG_CHANGE") == "1"
DECODE_FPS = 5
KEEPALIVE_S = 10.0
STALL_S = 30.0
INFER_HUNG_S = 60.0  # one inference takes ~27 ms: one running this long is wedged (the heartbeat stops)
WATCHED_S = 30.0  # a camera counts as watched for the minute only with a frame decoded and inferred this recently
HEALTHY_RUN_S = 300  # a decoder that delivered frames this long was healthy: its failure starts the backoff over
STDERR_LINES = 20  # ffmpeg's last stderr lines, logged when a decoder ends
KEEP_DAYS = 14
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)

stop = threading.Event()


def utc_day(t: float) -> str:
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%d")


class Model:
    """One compiled model shared by all cameras; inference is serialised (27 ms each on the Iris Xe)."""

    def __init__(self, path: str):
        core = ov.Core()
        # Intel iGPU when there is one (reference install: 27 ms a frame), else the CPU. PORCHLIGHT_DEVICE forces one.
        device = os.environ.get("PORCHLIGHT_DEVICE") or ("GPU" if "GPU" in core.available_devices else "CPU")
        print(f"inference on {device} (available: {', '.join(core.available_devices)})", flush=True)
        cfg = {"PERFORMANCE_HINT": "LATENCY"}
        if device == "CPU":  # same results as the Iris Xe on x86 (checked 2026-10-17); stops ARM's default from segfaulting
            cfg["INFERENCE_PRECISION_HINT"] = "f32"
        self.compiled = core.compile_model(path, device, cfg)
        self.side = self.compiled.input(0).get_partial_shape().get_min_shape()[2]
        self.out_boxes = next(o for o in self.compiled.outputs if o.get_partial_shape().get_min_shape()[-1] == 4)
        self.out_logits = next(o for o in self.compiled.outputs if o is not self.out_boxes)
        self.req = self.compiled.create_infer_request()
        self.lock = threading.Lock()
        self.busy_since: float | None = None  # when the running inference started (None between inferences)

    def infer(self, rgb: np.ndarray):
        a = cv2.resize(rgb, (self.side, self.side), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255.0
        x = ((a - MEAN) / STD).transpose(2, 0, 1)[None]
        with self.lock:
            t = time.perf_counter()
            self.busy_since = time.time()
            try:
                res = self.req.infer({0: x})
            finally:
                self.busy_since = None
            ms = (time.perf_counter() - t) * 1000
        return res[self.out_logits][0], res[self.out_boxes][0], ms


def jpeg(path: Path, img: np.ndarray, quality: int):
    """Write a JPEG whole or not at all: the end-of-track rewrite used to leave readers (search, faces, the verifier)
    a window to read half a picture (PY-14)."""
    tmp = path.with_name(path.stem + ".tmp.jpg")
    if cv2.imwrite(str(tmp), img, [cv2.IMWRITE_JPEG_QUALITY, quality]):
        os.replace(tmp, path)
    else:  # as before: a picture that can't be written is skipped, the event still goes out
        tmp.unlink(missing_ok=True)


class Writer:
    """Appends events and stores snapshots; prunes days older than KEEP_DAYS."""

    def __init__(self, root: Path):
        self.root = root
        self.lock = threading.Lock()
        (root / "events").mkdir(parents=True, exist_ok=True)
        (root / "snapshots").mkdir(parents=True, exist_ok=True)

    def event(self, rec: dict):
        with self.lock, open(self.root / "events" / f"{utc_day(rec['start'])}.jsonl", "a") as f:
            f.write(json.dumps(rec) + "\n")

    def snapshot(self, rec_id: str, start: float, rgb: np.ndarray, box) -> str:
        day = utc_day(start)
        d = self.root / "snapshots" / day
        d.mkdir(parents=True, exist_ok=True)
        h, w = rgb.shape[:2]
        x0, y0, x1, y1 = int(box[0] * w), int(box[1] * h), int(box[2] * w), int(box[3] * h)
        bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
        pad = max(x1 - x0, y1 - y0) // 2
        crop = bgr[max(0, y0 - pad):min(h, y1 + pad), max(0, x0 - pad):min(w, x1 + pad)]
        if crop.size:
            jpeg(d / f"{rec_id}-crop.jpg", crop, 88)
        th = 180
        thumb = cv2.resize(bgr, (max(1, w * th // h), th), interpolation=cv2.INTER_AREA)
        jpeg(d / f"{rec_id}-thumb.jpg", thumb, 80)
        boxed = bgr.copy()
        cv2.rectangle(boxed, (x0, y0), (x1, y1), (61, 138, 255), max(2, w // 320))
        jpeg(d / f"{rec_id}.jpg", boxed, 85)
        return f"{day}/{rec_id}.jpg"

    def close_orphans(self, now: float | None = None) -> list[str]:
        """End every event a previous run left open (SIGKILL, OOM, segfault, power cut: no close_open ran), at its
        last-seen time (its latest zones record, else its start). Open, it would pull every later track on its camera
        into one old moment for up to 2 h, and those pushes would be dropped as too old. Call before cameras start."""
        now = time.time() if now is None else now
        closed = []
        for day in sorted({utc_day(now - 86400), utc_day(now)}):  # events are filed by their start day
            path = self.root / "events" / f"{day}.jsonl"
            try:
                text = path.read_text()
            except FileNotFoundError:
                continue
            if text and not text.endswith("\n"):  # the kill cut a line short: don't glue our end onto it
                with self.lock, open(path, "a") as f:
                    f.write("\n")
            lines = text.splitlines()
            open_recs: dict[str, dict] = {}
            for line in lines:
                try:
                    r = json.loads(line)
                except ValueError:  # a line cut off by the crash
                    continue
                if not isinstance(r, dict) or not r.get("id"):
                    continue
                kind, rid = r.get("type"), r["id"]
                if kind == "start":
                    open_recs[rid] = {**r, "seen": r.get("start", 0)}
                elif kind == "zones" and rid in open_recs:
                    o = open_recs[rid]
                    o["zones"] = sorted(set(o.get("zones") or []) | set(r.get("zones") or []))
                    o["dwelled"] = r.get("dwelled", o.get("dwelled", []))
                    if r.get("crossed"):
                        o["crossed"] = sorted(set(o.get("crossed") or []) | set(r["crossed"]))
                    o["seen"] = max(o["seen"], r.get("at", 0))
                elif kind == "path" and rid in open_recs:
                    o = open_recs[rid]
                    o["path"] = r.get("path") or o.get("path", [])
                    if "held" in r:
                        o["held"] = r["held"]
                    o["seen"] = max(o["seen"], r.get("at", 0))
                elif kind == "end":
                    open_recs.pop(rid, None)
            for rid, o in open_recs.items():
                seen = o.pop("seen")
                self.event({**o, "type": "end", "end": round(seen, 3), "current": [], "orphaned": True})
                closed.append(rid)
        return closed

    def watching(self, cams: list[str]):
        """One line per minute: the cameras with live frames. The recorder upkeep deletes activity-only footage only
        from minutes the detector provably watched (a crashed or blind detector must not look like "no activity")."""
        if not cams:
            return
        (self.root / "watch").mkdir(parents=True, exist_ok=True)
        now = time.time()
        with self.lock, open(self.root / "watch" / f"{utc_day(now)}.jsonl", "a") as f:
            f.write(json.dumps({"t": round(now), "cameras": cams}) + "\n")

    def prune(self):
        cutoff = utc_day(time.time() - KEEP_DAYS * 86400)
        for sub in ("events", "snapshots", "watch"):
            if not (self.root / sub).is_dir():
                continue
            for p in (self.root / sub).iterdir():
                if p.name[:10] < cutoff:
                    shutil.rmtree(p) if p.is_dir() else p.unlink()


def crossed(t) -> dict:
    """The lines a track crossed, for its records: left out when none (records stay as they were without lines)."""
    return {"crossed": sorted(t.crossed)} if t.crossed else {}


def path_of(t, zones: list[dict]) -> dict:
    """A person's path so far, for its records: left out on cameras without the approach check, and for other labels."""
    return {"path": t.path.tell(), "held": t.path.held()} if t.label == "person" and wants_path(zones) else {}


class Zones:
    """The app's zones.json ({"cameras": {id: [zone, ...]}}), re-read at most every 5 s when its mtime changes."""

    def __init__(self, path: Path):
        self.path, self.mtime, self.checked, self.data = path, None, 0.0, {}
        self.lock = threading.Lock()

    def for_camera(self, cam_id: str) -> list[dict]:
        now = time.time()
        with self.lock:
            if now - self.checked >= 5:
                self.checked = now
                try:
                    m = self.path.stat().st_mtime
                    if m != self.mtime:
                        self.data = json.loads(self.path.read_text()).get("cameras", {})
                        self.mtime = m
                        print(f"zones loaded: {sum(len(v) for v in self.data.values())} zones", flush=True)
                except FileNotFoundError:
                    self.data, self.mtime = {}, None
                except (OSError, ValueError) as e:  # half-written or bad file: keep the last good zones
                    print(f"zones: {e}", flush=True)
            return self.data.get(cam_id, NO_ZONES)  # one shared empty list: the per-frame "zones changed" caches hold (PY-21)


NO_ZONES: list[dict] = []


class Pause:
    """The app's pause.json ({"at", "paused": {camera: since}}), re-read at most every 5 s. Missing, unreadable or
    stale (heartbeat older than PAUSE_STALE_S) = nothing paused."""

    def __init__(self, path: Path):
        self.path, self.checked, self.data = path, 0.0, {}
        self.lock = threading.Lock()

    def paused(self, cam_id: str) -> bool:
        now = time.time()
        with self.lock:
            if now - self.checked >= 5:
                self.checked = now
                try:
                    self.data = json.loads(self.path.read_text())
                except FileNotFoundError:
                    self.data = {}
                except (OSError, ValueError) as e:  # half-written: keep the last good read
                    print(f"pause: {e}", flush=True)
            # a file of another shape (null, a list, a text "at") pauses nothing, and never kills a camera thread (PY-8)
            data = self.data if isinstance(self.data, dict) else {}
            try:
                fresh = now - float(data.get("at", 0)) < PAUSE_STALE_S
            except (TypeError, ValueError):
                return False
            paused = data.get("paused")
            return fresh and isinstance(paused, dict) and cam_id in paused


class Paused(Exception):
    pass


def probe_size(stream: str) -> tuple[int, int]:
    p = subprocess.run(["ffprobe", "-v", "error", "-rtsp_transport", "tcp", "-select_streams", "v:0",
                        "-show_entries", "stream=width,height", "-of", "csv=p=0", GO2RTC_RTSP + stream],
                       capture_output=True, text=True, timeout=30)
    out = p.stdout.strip()
    if not out:  # go2rtc answers 404 while the camera is down
        raise RuntimeError(f"no video from {stream}: {p.stderr.strip().splitlines()[-1] if p.stderr.strip() else 'empty probe'}")
    w, h = (int(v) for v in out.split("\n")[0].split(","))
    return w, h


class Camera(threading.Thread):
    def __init__(self, cam: dict, model: Model, writer: Writer, zones: Zones, pause: Pause):
        super().__init__(name=f"cam-{cam['id']}", daemon=True)
        d = cam["detect"]
        self.id, self.stream = cam["id"], d["stream"]
        self.labels = set(d.get("labels", ["person", "dog", "cat", "animal", "car"]))
        self.thresholds = d.get("thresholds", {})
        self.max_fps = float(d.get("maxFps", 3))
        self.width = int(d.get("width", 640))
        self.model, self.writer, self.zones, self.pause = model, writer, zones, pause
        self.is_paused = False
        self.gate, self.tracker = MotionGate(), Tracker()
        self.mask_for, self.mask = None, None  # ignore areas, rebuilt when the zones list changes
        self.privacy = None  # privacy areas at the decoded frame's size (black before the model sees a frame)
        self.sens_for, self.sens = None, {**DEFAULT_THRESHOLDS, **self.thresholds}  # decode bars with sensitive zones
        self.lines_for, self.lines = None, []  # the camera's lines (kind "line"), rebuilt when the zones list changes
        self.best: dict[str, np.ndarray] = {}  # track id → frame at its best score
        self.proc: subprocess.Popen | None = None
        self.last_frame = 0.0  # last frame actually decoded (the DetectorBlind metric); never stamped at spawn
        self.last_infer = 0.0  # last frame the model ran on (KEEPALIVE_S apart at most while frames arrive)
        self.spawned_at = 0.0  # when the current decoder started: the stall watchdog's grace period
        self.first_frame_mono = None  # monotonic time of this decoder's first frame
        self.stderr: deque[str] = deque(maxlen=STDERR_LINES)
        self.stderr_thread: threading.Thread | None = None
        self.m = {"frames": 0, "inferences": 0, "restarts": 0, "events": {}, "infer_ms": 0.0, "motion": 0}

    def decoder_cmd(self, w: int, h: int) -> list[str]:
        # threads capped: uncapped, each decoder took ~31 and the 4th camera's hit TasksMax=128 (EAGAIN, crash loop)
        return ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "2", "-rtsp_transport", "tcp",
                "-timeout", "10000000", "-i", GO2RTC_RTSP + self.stream, "-an", "-filter_threads", "1",
                "-vf", f"fps={DECODE_FPS},scale={w}:{h}", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]

    def spawn(self, w: int, h: int):
        """Start ffmpeg; its stderr goes to a bounded tail (the 10-19 EAGAIN only showed as "decoder ended")."""
        proc = subprocess.Popen(self.decoder_cmd(w, h), stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=w * h * 3)
        tail = self.stderr = deque(maxlen=STDERR_LINES)  # a fresh one: a killed decoder's drain can't write into it

        def drain():
            with proc.stderr:
                for raw in iter(lambda: proc.stderr.readline(4096), b""):  # bounded: a deque of short lines
                    tail.append(raw[:500].decode(errors="replace").rstrip())

        self.stderr_thread = threading.Thread(target=drain, name=f"stderr-{self.id}", daemon=True)
        self.stderr_thread.start()
        return proc

    def log_stderr(self):
        """Print what ffmpeg said before it ended (once the drain has read it to the end)."""
        if self.stderr_thread:
            self.stderr_thread.join(timeout=2)
            self.stderr_thread = None
        for line in self.stderr:
            print(f"[{self.id}] ffmpeg: {line}", flush=True)
        self.stderr.clear()

    def stalled(self, now: float) -> bool:
        """A running decoder with no frame for STALL_S (counted from its start until the first frame)."""
        return self.proc is not None and now - max(self.last_frame, self.spawned_at) > STALL_S

    def watching(self, now: float) -> bool:
        """Frames really decoded and run through the model lately: what the watch log may claim (a decoder that
        respawns and dies, or a detector that decodes but never infers, must not count as watching)."""
        return now - self.last_frame < WATCHED_S and now - self.last_infer < WATCHED_S

    def run(self):
        backoff = 5
        self.load_ghosts()
        while not stop.is_set():
            if self.pause.paused(self.id):
                if not self.is_paused:
                    print(f"[{self.id}] paused (its people are home)", flush=True)
                self.is_paused = True
                stop.wait(5)
                continue
            if self.is_paused:
                print(f"[{self.id}] resumed", flush=True)
                self.is_paused, backoff = False, 5
            try:
                sw, sh = probe_size(self.stream)
                w = min(self.width, sw)
                h = int(round(w * sh / sw / 2) * 2)
                self.first_frame_mono = None
                self.spawned_at = time.time()  # not last_frame: a decoder that dies at once must not look like video
                self.proc = self.spawn(w, h)
                self.loop(w, h)
            except Paused:
                self.kill()
                self.close_open()
                continue
            except Exception as e:  # noqa: BLE001 — log and restart
                print(f"[{self.id}] {type(e).__name__}: {e}", flush=True)
            finally:
                self.kill()
            self.log_stderr()
            self.close_open()  # no frames while the decoder is down: end what was being followed
            if stop.is_set():
                break
            # loop() only ends by raising, so the reset is here: a decoder that delivered frames for HEALTHY_RUN_S
            # starts the backoff over (else every later go2rtc blink cost a minute of no detection)
            if self.first_frame_mono is not None and time.monotonic() - self.first_frame_mono >= HEALTHY_RUN_S:
                backoff = 5
            self.m["restarts"] += 1
            print(f"[{self.id}] restarting decoder in {backoff}s", flush=True)
            stop.wait(backoff)
            backoff = min(backoff * 2, 60)

    def kill(self):
        if self.proc and self.proc.poll() is None:
            self.proc.kill()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
        self.proc = None

    def loop(self, w: int, h: int):
        size = w * h * 3
        last_det = 0.0
        while not stop.is_set():
            buf = self.proc.stdout.read(size)
            if not buf or len(buf) < size:
                raise RuntimeError("decoder ended")
            now = time.time()
            self.last_frame = now
            if self.first_frame_mono is None:
                self.first_frame_mono = time.monotonic()
            self.m["frames"] += 1
            if self.pause.paused(self.id):  # cheap: re-reads the file at most every 5 s
                raise Paused()
            rgb = np.frombuffer(buf, np.uint8).reshape(h, w, 3)
            small = cv2.resize(cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY), (160, 90), interpolation=cv2.INTER_AREA)
            zones_now = self.zones.for_camera(self.id)
            if zones_now is not self.mask_for:
                self.mask_for, self.mask, self.privacy = zones_now, mask_grid(zones_now), privacy_pixels(zones_now, w, h)
            moving = self.gate.update(small, self.mask)
            self.m["motion"] += int(moving)
            due = now - last_det >= 1.0 / self.max_fps
            if not due or not (moving or self.tracker.active() or now - last_det >= KEEPALIVE_S):
                continue
            last_det = now
            # privacy areas black from here on: the model never sees them, and the best frames this keeps (the
            # snapshots, close-ups and thumbs, so search, faces' close-ups, Claude and push images) never show them
            rgb = black_out(rgb, self.privacy)
            logits, boxes, ms = self.model.infer(rgb)
            self.last_infer = now
            self.m["inferences"] += 1
            self.m["infer_ms"] = 0.9 * self.m["infer_ms"] + 0.1 * ms if self.m["infer_ms"] else ms
            if zones_now is not self.sens_for:  # sensitive zones lower the decode bar; keep_sensitive puts it back elsewhere
                self.sens_for, self.sens = zones_now, sensitive_thresholds(self.thresholds, self.labels, zones_now)
            dets = decode(logits, boxes, self.labels, self.sens)
            if self.sens != {**DEFAULT_THRESHOLDS, **self.thresholds}:
                dets = keep_sensitive(dets, self.thresholds, zones_now)
            if self.mask is not None:  # a "person" that is mostly a hanging decoration
                dets = [d for d in dets if masked_fraction(d.box, self.mask) < 0.8]
            before = {t.id: t.best_score for t in self.tracker.tracks}
            events = self.tracker.update(dets, now)
            zones = zones_now  # the same list all frame long, even if a reload lands meanwhile (PY-21)
            if zones is not self.lines_for:
                self.lines_for, self.lines = zones, lines_of(zones)
            moved = []
            for t in self.tracker.tracks:
                if t.last == now:
                    cur = frozenset(zones_for(t.box, t.label, zones)) if zones else frozenset()
                    t.zones.update(cur)
                    dw = update_dwell(t.entered, cur, zones, now) - t.dwelled
                    t.dwelled |= dw
                    cx = (update_crossings(t.sides, t.box, t.label, self.lines) - t.crossed) if self.lines else set()
                    t.crossed |= cx
                    if cur != t.current or dw or cx:
                        t.current = cur
                        if t.event_open:
                            moved.append(t)
            for t in self.tracker.tracks:
                if t.best_score > before.get(t.id, -1):  # rgb is a read-only view of this frame's own bytes: tracks
                    self.best[t.id] = rgb  # that peaked on one frame share it (a copy each held ~0.7 MB per track, PY-18)
            for ev in events:
                self.emit(ev)
            for t in moved:  # an open event stepped into or out of a zone
                if t.event_open:
                    self.writer.event({"type": "zones", "id": t.id, "camera": self.id, "label": t.label, "start": round(t.first, 3),
                                       "at": round(now, 3), "zones": sorted(t.zones), "current": sorted(t.current),
                                       "dwelled": sorted(t.dwelled), **crossed(t)})
            for t in self.tracker.tracks:  # how someone on their way has moved since it was last written
                if t.event_open and t.last == now and t.path.due() and (p := path_of(t, zones)):
                    self.writer.event({"type": "path", "id": t.id, "camera": self.id, "label": t.label,
                                       "start": round(t.first, 3), "at": round(now, 3), **p})
            live = {t.id for t in self.tracker.tracks}
            for tid in [k for k in self.best if k not in live]:
                del self.best[tid]

    def close_open(self):
        """End every open event at its last sighting (decoder lost, or shutting down) so nothing hangs open, and keep
        the parked things for the next run. Never raises: it runs outside run()'s try, and a full or failing disk
        used to end the camera's thread for good while the process stayed up (PY-8)."""
        for ev in self.tracker.close_all():
            try:
                self.emit(ev)
            except Exception as e:  # noqa: BLE001
                print(f"[{self.id}] couldn't write the end of {ev.track.id}: {type(e).__name__}: {e}", flush=True)
        self.best.clear()
        self.save_ghosts()

    def ghosts_file(self) -> Path:
        return self.writer.root / "ghosts" / f"{self.id}.json"

    def save_ghosts(self):
        """Parked things (ghosts) survive a detector restart (deploy, crash restart), so a car parked in the driveway
        isn't a new arrival and a push afterwards (PY-4). Only for ghost_ttl: load_ghosts drops older ones."""
        try:
            f = self.ghosts_file()
            f.parent.mkdir(parents=True, exist_ok=True)
            tmp = f.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.tracker.ghost_state()))
            os.replace(tmp, f)
        except OSError as e:
            print(f"[{self.id}] ghosts: {e}", flush=True)

    def load_ghosts(self):
        try:
            state = json.loads(self.ghosts_file().read_text())
        except FileNotFoundError:
            return
        except (OSError, ValueError) as e:
            print(f"[{self.id}] ghosts: {e}", flush=True)
            return
        n = self.tracker.load_ghosts(state, time.time())
        if n:
            print(f"[{self.id}] {n} parked thing(s) kept from the last run", flush=True)

    def emit(self, ev):
        t = ev.track
        rec = {"type": ev.kind, "id": t.id, "camera": self.id, "label": t.label, "start": round(t.first, 3),
               "score": round(t.best_score, 3), "box": [round(v, 4) for v in t.best_box], "zones": sorted(t.zones),
               "current": sorted(t.current), "dwelled": sorted(t.dwelled), **crossed(t),
               **path_of(t, self.zones.for_camera(self.id))}
        frame = self.best.get(t.id)
        if frame is not None:
            rec["snapshot"] = self.writer.snapshot(t.id, t.first, frame, t.best_box)
        if ev.kind == "end":
            rec["end"] = round(ev.at, 3)
            counts = self.m["events"]
            counts[t.label] = counts.get(t.label, 0) + 1
        self.writer.event(rec)
        print(f"[{self.id}] {ev.kind} {t.label} {t.id} score {t.best_score:.2f}", flush=True)


def heartbeat(cams: list[Camera], now: float) -> float:
    """The detector's heartbeat (PorchlightDetectorDown): now, unless the model has been stuck in one inference for
    INFER_HUNG_S (a wedged OpenVINO call blocks every camera while this main thread kept the heartbeat fresh,
    TEST-16); then it stays at that inference's start, so the alert fires as if the detector had stopped."""
    started = [s for s in {getattr(c.model, "busy_since", None) for c in cams} if s is not None]
    return min(started) if started and now - min(started) > INFER_HUNG_S else now


def write_metrics(cams: list[Camera]):
    now = time.time()
    lines = ["# TYPE porchlight_detect_frames_total counter", "# TYPE porchlight_detect_inferences_total counter",
             "# TYPE porchlight_detect_decoder_restarts_total counter", "# TYPE porchlight_detect_last_frame_age_seconds gauge",
             "# TYPE porchlight_detect_infer_ms gauge", "# TYPE porchlight_detect_paused gauge", "# TYPE porchlight_detect_events_total counter",
             "# HELP porchlight_detect_motion_frames_total Decoded frames in which the motion gate saw movement (divide by frames_total for the open fraction)",
             "# TYPE porchlight_detect_motion_frames_total counter"]
    for c in cams:
        l = f'camera="{c.id}"'
        lines += [f"porchlight_detect_frames_total{{{l}}} {c.m['frames']}",
                  f"porchlight_detect_inferences_total{{{l}}} {c.m['inferences']}",
                  f"porchlight_detect_motion_frames_total{{{l}}} {c.m['motion']}",
                  f"porchlight_detect_decoder_restarts_total{{{l}}} {c.m['restarts']}",
                  f"porchlight_detect_paused{{{l}}} {int(c.is_paused)}",
                  f"porchlight_detect_infer_ms{{{l}}} {c.m['infer_ms']:.1f}"]
        if not c.is_paused:  # no frames on purpose: leave the age out so PorchlightDetectorBlind stays quiet
            lines.append(f"porchlight_detect_last_frame_age_seconds{{{l}}} {now - c.last_frame if c.last_frame else 1e9:.0f}")
        for label, n in list(c.m["events"].items()):  # copy: camera threads add labels while we write
            lines.append(f'porchlight_detect_events_total{{{l},label="{label}"}} {n}')
    lines.append(f"porchlight_detect_last_write_timestamp_seconds {heartbeat(cams, now):.0f}")
    tmp = METRICS.with_suffix(".tmp")
    try:
        tmp.write_text("\n".join(lines) + "\n")
        os.replace(tmp, METRICS)
    except OSError as e:
        print(f"metrics: {e}", flush=True)


def detect_fingerprint(cfg: dict) -> str:
    """What the detector depends on in the config: cameras with `detect` (others never restart it)."""
    return json.dumps([c for c in cfg.get("cameras", []) if c.get("detect")], sort_keys=True)


def config_changed(since: str) -> bool:
    try:
        with open(CONFIG) as f:
            return detect_fingerprint(json.load(f)) != since
    except (OSError, ValueError):
        return False  # mid-write or unreadable: look again next time


def arm_refusal() -> str | None:
    """OpenVINO's ARM CPU path runs this INT8 model but its scores are meaningless (2026-10-17: a dog the x86 CPU and
    the Iris Xe both score 0.69 came out at 0.1-0.2 on Apple Silicon). Wrong detections are worse than none."""
    if platform.machine().lower() in ("aarch64", "arm64") and os.environ.get("PORCHLIGHT_ALLOW_ARM") != "1":
        return ("this detector model gives wrong results on ARM CPUs (Raspberry Pi, Apple Silicon) for now; "
                "run Porchlight on an x86-64 machine for detection. Recording and live view work without it.")
    return None


def main():
    refusal = arm_refusal()
    if refusal:
        print(f"detection off: {refusal}", flush=True)
        while True:  # stay up (no restart loop); nothing to do
            time.sleep(3600)
    while WATCH_CONFIG and not os.path.exists(CONFIG):  # container start: the app writes it first
        time.sleep(2)
    cfg = json.load(open(CONFIG))
    fp = detect_fingerprint(cfg)
    cams_cfg = [c for c in cfg["cameras"] if c.get("detect")]
    if not cams_cfg:
        print("no camera has `detect`; nothing to do", flush=True)
        if WATCH_CONFIG:  # wait for a camera instead of exiting into a restart loop
            while not config_changed(fp):
                time.sleep(5)
            print("config changed: restarting", flush=True)
        return
    model = Model(MODEL)
    writer = Writer(STATE)
    writer.prune()
    for rid in writer.close_orphans():
        print(f"closed {rid}: left open by the last run", flush=True)
    zones = Zones(ZONES)
    pause = Pause(PAUSE)
    cams = [Camera(c, model, writer, zones, pause) for c in cams_cfg]
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    for c in cams:
        c.start()
    print(f"detecting on {', '.join(c.id for c in cams)} with {Path(MODEL).name} (input {model.side})", flush=True)
    last_prune = time.time()
    last_watch = 0.0
    while not stop.wait(15):
        if time.time() - last_watch >= 60:  # proof of watching, for the recorder upkeep's activity-only cameras
            writer.watching([c.id for c in cams if c.watching(time.time())])
            last_watch = time.time()
        for c in cams:  # stall watchdog: a decoder that stops producing frames is killed (its thread restarts it)
            if c.stalled(time.time()):
                print(f"[{c.id}] no frame for {STALL_S:.0f}s, killing decoder", flush=True)
                c.kill()
        write_metrics(cams)
        if WATCH_CONFIG and config_changed(fp):
            print("config changed: restarting with the new cameras", flush=True)
            stop.set()
            break
        if time.time() - last_prune > 3600:
            writer.prune()
            last_prune = time.time()
    for c in cams:
        c.kill()
    for c in cams:  # let each thread close its open events before the process exits
        c.join(timeout=5)


if __name__ == "__main__":
    main()
