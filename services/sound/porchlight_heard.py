#!/usr/bin/env python3
"""Porchlight heard: glass breaking and dog barking (YAMNet) on cameras with "sounds", in a unit of its own.

Why its own unit (porchlight-heard.service, PR 64 reviews): smoke and CO (porchlight-sound.service) must never be
weakened, delayed or starved by glass and barks. A separate unit is a separate process tree and cgroup: YAMNet's
memory (OOM), threads (TasksMax), crashes and hangs, and every glass-only camera's decoder, count against this unit's
limits only, never against the alarm decoder. The two share nothing at run time; the app reads both event folders.

- One ffmpeg per camera reads only the audio of the go2rtc restream (never the camera: rule 1), supervised as in the
  sound service (porchlight_sound.Listener: restart on exit or stall, with backoff), then sound_classes.Classes
  scores it with YAMNet (OpenVINO, one CPU thread) and writes events in the detector's format to
  $STATE_DIRECTORY/events (/var/lib/porchlight-heard), a go2rtc frame (privacy areas black) as the picture.
- A hang in the model (a window going into inference and not coming back for HANG_S) ends the process, so systemd
  starts it again with backoff, instead of glass and barks going quietly dead (health = outcome, rule 5).
- No model file, or one that won't load: said once, then it waits for the config to change.
- Health: per camera, last audio and porchlight_sound_heard_up (model loaded, inference flowing), glass / bark
  counts and the highest score per sound (porchlight_sound_heard_total, porchlight_sound_class_peak), in its own
  textfile. PorchlightGlassBarkDeaf says when a camera's glass / bark check hears nothing; it never claims smoke / CO.
- Nothing is recorded or sent anywhere: the audio is looked at and dropped.
"""
from __future__ import annotations

import dataclasses
import json
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

import numpy as np

import porchlight_sound as ps
import sound_classes as scl

CONFIG = ps.CONFIG
STATE = Path(os.environ.get("STATE_DIRECTORY", "/var/lib/porchlight-heard"))
METRICS = Path(os.environ.get("PORCHLIGHT_METRICS", "/var/lib/prometheus/node-exporter/porchlight_heard.prom"))
YAMNET = os.environ.get("PORCHLIGHT_YAMNET", "/opt/porchlight-models/yamnet.xml")
PAUSE = Path(os.environ.get("PORCHLIGHT_PAUSE", "/var/lib/porchlight/pause.json"))
PAUSE_STALE_S = 180  # as the detector and the app's pause.ts: an old file pauses nothing
HANG_S = 60  # one inference call (a few ms) taking this long is a hung model
stop = ps.stop


def heard_rules(cam: dict, say: bool = True) -> dict[str, scl.Rule]:
    """The YAMNet sounds a camera listens for (its "sounds": {"labels": [...], "thresholds": {label: score},
    "minDbfs": {label: dBFS}}), each with the measured default rule and the camera's own threshold and loudness floor.
    Unknown labels are left out (and logged)."""
    cfg = cam.get("sounds") or {}
    out = {}
    for label in cfg.get("labels") or []:
        if label not in scl.RULES:
            if say:
                print(f"[{cam.get('id')}] unknown sound {label!r}: not listened for", flush=True)
            continue
        r = scl.RULES[label]
        th, floor = (cfg.get("thresholds") or {}).get(label), (cfg.get("minDbfs") or {}).get(label)
        if th is not None:
            r = dataclasses.replace(r, threshold=float(th))
        if floor is not None:
            r = dataclasses.replace(r, min_dbfs=float(floor))
        out[label] = r
    return out


def heard_fingerprint(cfg: dict) -> str:
    """What this service depends on: a change restarts it (and only it; smoke / CO never notice)."""
    return json.dumps(sorted((c["id"], ps.sound_stream(c), c.get("sounds")) for c in cfg.get("cameras", []) if c.get("sounds")),
                      sort_keys=True)


def heard_cameras(cfg: dict) -> list[dict]:
    return [c for c in cfg.get("cameras", []) if heard_rules(c, say=False) and ps.sound_stream(c)]


def model_there() -> bool:
    return os.path.isfile(YAMNET) and os.path.isfile(os.path.splitext(YAMNET)[0] + ".bin")


class Pause:
    """The app's pause.json ({"at", "paused": {camera: since}}), as the detector reads it: a camera paused while its
    people are home (pauseWhenHome, pauseWhat "watch") isn't listened to either, so no glass / bark moment or room
    picture is kept then. Re-read at most every 5 s; missing, unreadable, odd or stale (180 s) = nothing paused.
    Smoke / CO (porchlight-sound) are never paused."""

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
            data = self.data if isinstance(self.data, dict) else {}
            try:
                fresh = now - float(data.get("at", 0)) < PAUSE_STALE_S
            except (TypeError, ValueError):
                return False
            paused = data.get("paused")
            return fresh and isinstance(paused, dict) and cam_id in paused


NOT_PAUSED = Pause(Path("/nonexistent/pause.json"))


class HeardListener(ps.Listener):
    """The sound service's supervised decoder, with glass / barks instead of the smoke / CO patterns."""

    def __init__(self, cam: dict, writer: ps.Writer, model, pause: Pause = NOT_PAUSED):
        super().__init__(cam, writer)
        self.name = f"heard-{self.id}"
        self.pause = pause
        self.is_paused = False
        self.rules = heard_rules(cam)
        self.model = model
        self.classes = scl.Classes(self.id, model, self.rules)
        self.busy_since: float | None = None  # monotonic time an inference started; None while not in one
        self.heard_at = 0.0  # last time audio went through the model's front end (heard_up)

    def spawn(self):
        """Audio only: the RTSP demuxer sets up just the audio track (-allowed_media_types), so go2rtc never sends this
        reader the video (-vn alone only drops it on output)."""
        return subprocess.Popen(
            ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-rtsp_transport", "tcp", "-timeout", "10000000",
             "-allowed_media_types", "audio", "-i", ps.GO2RTC_RTSP + self.stream, "-vn", "-ac", "1", "-ar", str(ps.sc.SR),
             "-f", "s16le", "pipe:1"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=ps.CHUNK * 2)

    def hear(self, x: np.ndarray, t: float) -> list[dict]:
        if self.pause.paused(self.id):  # its people are home: nothing heard, nothing kept; what was open ends now
            if not self.is_paused:
                print(f"[{self.id}] paused (its people are home)", flush=True)
                self.is_paused = True
                out = self.classes.close()
                self.restart_clock()
                return out
            return []
        if self.is_paused:
            print(f"[{self.id}] listening again", flush=True)
            self.is_paused = False
            self.restart_clock()
        self.busy_since = time.monotonic()
        try:
            return self.classes.feed(x, t)
        finally:
            self.busy_since = None
            self.heard_at = time.time()

    def close_all(self) -> list[dict]:
        return self.classes.close()

    def restart_clock(self):
        self.classes = scl.Classes(self.id, self.model, self.rules)

    def hung(self, now: float) -> bool:
        b = self.busy_since
        return b is not None and now - b > HANG_S


def check_hung(cams: list[HeardListener], exit=os._exit) -> None:
    """A model stuck in one inference: end the process (exit 70) so systemd starts it again with backoff, rather than
    glass and barks going quietly dead. What was open is closed by close_orphans at the next start."""
    now = time.monotonic()
    for c in cams:
        if c.hung(now):
            print(f"[{c.id}] the model has been in one inference for over {HANG_S}s: exiting to restart", flush=True)
            write_metrics(cams)
            exit(70)
            return


HEADER = ["# TYPE porchlight_heard_last_audio_timestamp_seconds gauge", "# TYPE porchlight_sound_heard_up gauge",
          "# TYPE porchlight_sound_heard_total counter", "# TYPE porchlight_sound_class_peak gauge",
          "# TYPE porchlight_heard_restarts_total counter", "# TYPE porchlight_heard_model_loaded gauge",
          "# TYPE porchlight_heard_paused gauge"]


def write_textfile(lines: list[str]):
    try:
        tmp = METRICS.with_suffix(".tmp")
        tmp.write_text("\n".join(HEADER + lines) + "\n")
        os.replace(tmp, METRICS)
    except OSError as e:
        print(f"metrics: {e}", flush=True)


def write_idle_metrics(cams_cfg: list[dict]):
    """Waiting: the textfile says so at once, never a frozen copy of the last run (PR 64 final review: a stale last-audio
    line kept PorchlightGlassBarkDeaf firing after glass / barks were turned off). No camera with sounds: no series at
    all. Cameras with sounds but no usable model: model_loaded 0 each (PorchlightGlassBarkNoModel)."""
    write_textfile([f'porchlight_heard_model_loaded{{camera="{c["id"]}"}} 0' for c in cams_cfg])


def write_metrics(cams: list[HeardListener]):
    lines = []
    now = time.time()
    for c in cams:
        lab = f'camera="{c.id}"'
        up = int(c.last_audio > 0 and now - c.heard_at < 60 and not c.hung(time.monotonic()))
        lines += [f"porchlight_heard_model_loaded{{{lab}}} 1",
                  f"porchlight_heard_paused{{{lab}}} {int(c.is_paused)}",
                  f"porchlight_sound_heard_up{{{lab}}} {up}",
                  f"porchlight_heard_restarts_total{{{lab}}} {c.m['restarts']}"]
        if not c.is_paused:  # paused on purpose: leave the age out so PorchlightGlassBarkDeaf stays quiet
            lines.append(f"porchlight_heard_last_audio_timestamp_seconds{{{lab}}} {c.last_audio:.0f}")
        for kind in c.rules:  # the highest YAMNet score since the last write: how close it came to the threshold
            lines += [f'porchlight_sound_heard_total{{{lab},kind="{kind}"}} {c.m["alarms"].get(kind, 0)}',
                      f'porchlight_sound_class_peak{{{lab},kind="{kind}"}} {c.classes.peak.get(kind, 0.0):.3f}']
        c.classes.peak = {}
    write_textfile(lines)


def read_config() -> dict | None:
    try:
        with open(CONFIG) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def wait_for_change(fp: str, why: str, cams_cfg: list[dict]) -> bool:
    """Nothing to do (no camera, no model): say so in the textfile and the log, then stay up quietly until the config
    (or the model file) changes. True = changed (start over), False = asked to stop."""
    print(f"{why}; waiting for the config to change", flush=True)
    write_idle_metrics(cams_cfg)
    had = model_there()
    while not stop.wait(5):
        cfg = read_config()
        if (cfg is not None and heard_fingerprint(cfg) != fp) or model_there() != had:
            print("config or model changed: starting over", flush=True)
            return True
    return False


def main() -> str | None:
    """Runs until asked to stop (None) or until the config or model changes ("restart": start over in place)."""
    while ps.WATCH_CONFIG and not os.path.exists(CONFIG):  # container start: the app writes it first
        time.sleep(2)
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    cfg = json.load(open(CONFIG))
    fp = heard_fingerprint(cfg)
    cams_cfg = heard_cameras(cfg)
    if not cams_cfg:
        return "restart" if wait_for_change(fp, "no camera has `sounds`", []) else None
    if not model_there():
        return "restart" if wait_for_change(fp, f"glass / bark off: no model at {YAMNET}", cams_cfg) else None
    try:
        model = scl.Model(YAMNET)
    except Exception as e:  # noqa: BLE001 — a broken model file: say so, don't crash-loop
        changed = wait_for_change(fp, f"glass / bark off: can't load {YAMNET}: {type(e).__name__}: {e}", cams_cfg)
        return "restart" if changed else None
    writer = ps.Writer(STATE)
    writer.prune()
    for rid in writer.close_orphans():
        print(f"closed {rid}: left open by the last run", flush=True)
    pause = Pause(PAUSE)
    cams = [HeardListener(c, writer, model, pause) for c in cams_cfg]
    for c in cams:
        c.start()
        what = ", ".join(f"{k} (score {r.threshold}, louder than {r.min_dbfs:.0f} dBFS)" for k, r in c.rules.items())
        print(f"[{c.id}] listening on {c.stream} for {what}", flush=True)
    last_prune = time.time()
    outcome = None
    while not stop.wait(15):
        for c in cams:
            if c.stalled(time.time()):
                print(f"[{c.id}] no audio for {ps.STALL_S}s, killing decoder", flush=True)
                c.kill()
        check_hung(cams)
        write_metrics(cams)
        new = read_config()
        if new is not None and heard_fingerprint(new) != fp:
            print("config changed: starting over with the new cameras", flush=True)
            outcome = "restart"
            stop.set()
            break
        if time.time() - last_prune > 86400:
            writer.prune()
            last_prune = time.time()
    for c in cams:
        c.kill()
    for c in cams:  # let each thread close what it had open before the process exits
        c.join(timeout=5)
    return outcome


def run(execv=os.execv) -> None:
    """A config or model change starts the program over in place (same process): systemd counts no restart, so
    RestartSteps' backoff stays for real failures (a hung model's exit 70, a crash) (PR 64 final review)."""
    if main() == "restart":
        sys.stdout.flush()
        execv(sys.executable, [sys.executable, *sys.argv])


if __name__ == "__main__":
    run()
