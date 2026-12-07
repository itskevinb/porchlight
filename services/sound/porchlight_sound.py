#!/usr/bin/env python3
"""Porchlight sound: listens to the microphone of cameras with "sound": true and records smoke / CO alarm events.

- ffmpeg (supervised here: restarted on exit or stall, with backoff) decodes only the audio of the go2rtc restream
  (never the camera itself: rule 1) to 16 kHz mono PCM; sound_core.Detector finds the alarm patterns.
- Events go to $STATE_DIRECTORY/events/YYYY-MM-DD.jsonl in the detector's format (start/end records, label
  smoke_alarm / co_alarm, box = the whole frame), with a frame from go2rtc at the start as the snapshot, so the app
  turns them into moments like any detection (source.ts reads this folder too) and pushes them to everyone.
- Glass breaking and barks are not here: they run in their own unit (porchlight_heard.py, porchlight-heard.service),
  its own process tree and cgroup, so YAMNet's memory, threads, crashes or hangs can never touch this one (PR 64
  reviews). This service imports neither OpenVINO nor the model.
- Nothing is recorded or sent anywhere: the audio is only looked at, a second at a time, then dropped. The porch_cam
  camera sits inside the house, so its microphone hears the house; that's why this stays local.
- Health: last audio time, level and the loudest alarm-band tone per camera in the node-exporter textfile; Prometheus
  alerts when a microphone goes quiet (rule 5: outcome, not process alive).
"""
from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import threading
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

import sound_core as sc

CONFIG = os.environ.get("PORCHLIGHT_CONFIG", "/etc/porchlight/porchlight.json")
STATE = Path(os.environ.get("STATE_DIRECTORY", "/var/lib/porchlight-sound"))
METRICS = Path(os.environ.get("PORCHLIGHT_METRICS", "/var/lib/prometheus/node-exporter/porchlight_sound.prom"))
GO2RTC_RTSP = os.environ.get("PORCHLIGHT_GO2RTC_RTSP", "rtsp://127.0.0.1:8554/")
GO2RTC_API = os.environ.get("PORCHLIGHT_GO2RTC_API", "http://127.0.0.1:1984")
ZONES = Path(os.environ.get("PORCHLIGHT_ZONES", "/var/lib/porchlight/zones.json"))
WATCH_CONFIG = os.environ.get("PORCHLIGHT_EXIT_ON_CONFIG_CHANGE") == "1"
KEEP_DAYS = 400  # a handful of lines a year; the moments history keeps alarms this long too
STALL_S = 30
HEALTHY_RUN_S = 300  # a decoder run this long was healthy: its failure starts the backoff over
NO_AUDIO_WAIT_S = 300  # a stream with no audio track is asked again this often (not every minute, forever)
# ...after asking again 5 s later (a stream go2rtc is just setting up again can show no audio track once: believing it
# left the listener deaf for 5 min, PR 75 review), then 10, 20, ... up to NO_AUDIO_WAIT_S
NO_AUDIO_FIRST_S = 5
CHUNK = sc.SR // 2  # read half a second at a time
stop = threading.Event()


def utc_day(t: float) -> str:
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%d")


def sound_stream(cam: dict) -> str | None:
    """The go2rtc stream to listen to: the recorded one (it has the audio), else the detector's, else the live one."""
    return (cam.get("record") or {}).get("stream") or (cam.get("detect") or {}).get("stream") or (cam.get("live") or {}).get("full")


class Writer:
    def __init__(self, root: Path):
        self.root = root
        self.lock = threading.Lock()
        (root / "events").mkdir(parents=True, exist_ok=True)
        (root / "snapshots").mkdir(parents=True, exist_ok=True)

    def event(self, rec: dict):
        with self.lock, open(self.root / "events" / f"{utc_day(rec['start'])}.jsonl", "a") as f:
            f.write(json.dumps(rec) + "\n")

    @staticmethod
    def snapshot_path(rec_id: str, start: float) -> str:
        return f"{utc_day(start)}/{rec_id}.jpg"

    def snapshot(self, rec_id: str, start: float, stream: str, camera: str | None = None) -> str | None:
        """A frame from go2rtc (it already has the stream open) as the moment's picture, the camera's privacy areas
        black. None if it can't get one (or can't black them out: then no picture rather than an unmasked one)."""
        try:
            with urllib.request.urlopen(f"{GO2RTC_API}/api/frame.jpeg?src={stream}", timeout=10) as r:
                data = r.read()
            data = masked_jpeg(data, privacy_areas(camera))
            if data is None:
                print(f"snapshot for {rec_id}: couldn't black out its privacy areas, none kept", flush=True)
                return None
            day = utc_day(start)
            d = self.root / "snapshots" / day
            d.mkdir(parents=True, exist_ok=True)
            tmp = d / f"{rec_id}.tmp"  # readers never see half a picture
            tmp.write_bytes(data)
            os.replace(tmp, d / f"{rec_id}.jpg")
        except OSError as e:
            print(f"snapshot for {rec_id}: {e}", flush=True)
            return None
        try:  # a small one for lists, like the detector's
            import cv2
            img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
            if img is not None:
                h, w = img.shape[:2]
                cv2.imwrite(str(d / f"{rec_id}-thumb.jpg"), cv2.resize(img, (max(1, w * 180 // h), 180), interpolation=cv2.INTER_AREA))
        except ImportError:
            pass
        return self.snapshot_path(rec_id, start)

    def close_orphans(self, now: float | None = None) -> list[str]:
        """End every alarm a previous run left open (SIGKILL, OOM, segfault: Detector.close never ran), at its start
        (the only time written). Open, it would pull every later alarm on that camera into the old moment, whose
        push was already sent, so a real alarm would get no urgent push. Call before the listeners start."""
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
                if r.get("type") == "start":
                    open_recs[r["id"]] = r
                elif r.get("type") == "end":
                    open_recs.pop(r["id"], None)
            for rid, r in open_recs.items():
                self.event({**r, "type": "end", "end": r.get("start", now), "orphaned": True})
                closed.append(rid)
        return closed

    def prune(self):
        cutoff = utc_day(time.time() - KEEP_DAYS * 86400)
        for sub in ("events", "snapshots"):
            for p in (self.root / sub).iterdir():
                if p.name[:10] < cutoff:
                    shutil.rmtree(p) if p.is_dir() else p.unlink()


def privacy_areas(camera: str | None) -> list[list]:
    """The camera's privacy polygons (zone kind "privacy") from the app's zones.json; none when it can't be read."""
    if not camera:
        return []
    try:
        zones = json.loads(ZONES.read_text()).get("cameras", {}).get(camera, [])
    except FileNotFoundError:
        return []
    except (OSError, ValueError, AttributeError) as e:
        print(f"zones: {e}", flush=True)
        return [[[0, 0], [1, 0], [1, 1], [0, 1]]]  # unreadable: black the whole picture rather than guess
    return [z["points"] for z in zones if isinstance(z, dict) and z.get("kind") == "privacy" and len(z.get("points") or []) >= 3]


def masked_jpeg(data: bytes, polys: list[list]) -> bytes | None:
    """The JPEG with these polygons (0..1 fractions) filled black, grown by a pixel; as it is when there are none.
    None when it has to be masked and can't be (no OpenCV, not a picture)."""
    if not polys:
        return data
    try:
        import cv2
    except ImportError:
        return None
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return None
    h, w = img.shape[:2]
    m = np.zeros((h, w), np.uint8)
    for poly in polys:
        cv2.fillPoly(m, [np.array([[round(x * w), round(y * h)] for x, y in poly], np.int32)], 255)
    img[cv2.dilate(m, np.ones((3, 3), np.uint8)) > 0] = 0
    ok, out = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 88])
    return out.tobytes() if ok else None


class Listener(threading.Thread):
    def __init__(self, cam: dict, writer: Writer):
        super().__init__(name=f"sound-{cam['id']}", daemon=True)
        self.id, self.stream, self.writer = cam["id"], sound_stream(cam), writer
        self.detector = sc.Detector(self.id)
        self.emit_lock = threading.Lock()  # the snapshot thread and this one never interleave a record
        self.proc: subprocess.Popen | None = None
        self.last_audio = 0.0  # last audio actually read (the SoundDeaf metric); never stamped at spawn
        self.spawned_at = 0.0  # when the current decoder started: the stall watchdog's grace period
        self.rms_dbfs = -120.0
        self.snapshots: dict[str, str] = {}  # alarm id -> snapshot, carried onto its end record
        self.m = {"restarts": 0, "alarms": {}}
        self.no_audio_track = False  # go2rtc's stream for this camera has no audio: nothing can be heard (metric)
        self.no_audio_wait = 0  # the wait after the last "no audio track" answer, 0 = none in a row

    # What this listener does with the audio (porchlight_heard.HeardListener does glass / barks instead).
    def hear(self, x: np.ndarray, t: float) -> list[dict]:
        return self.detector.feed(x, t)

    def close_all(self) -> list[dict]:
        """End what is sounding: the stream is gone or jumped."""
        return self.detector.close()

    def restart_clock(self):
        self.detector = sc.Detector(self.id)

    def spawn(self):
        """Audio only: the RTSP demuxer sets up just the audio track (-allowed_media_types), so go2rtc never sends this
        reader the video (-vn alone only drops it on output)."""
        return subprocess.Popen(
            ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-rtsp_transport", "tcp", "-timeout", "10000000",
             "-allowed_media_types", "audio", "-i", GO2RTC_RTSP + self.stream, "-vn", "-ac", "1", "-ar", str(sc.SR),
             "-f", "s16le", "pipe:1"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=CHUNK * 2)

    def has_audio(self) -> bool | None:
        """Does go2rtc's stream carry an audio track? None when it can't tell (go2rtc down, camera offline). Asked only
        after a decoder that gave no audio at all, so a healthy listener never runs it."""
        try:
            p = subprocess.run(
                ["ffprobe", "-v", "error", "-rtsp_transport", "tcp", "-timeout", "5000000", "-show_entries",
                 "stream=codec_type", "-of", "csv=p=0", GO2RTC_RTSP + self.stream],
                capture_output=True, text=True, timeout=15)
        except (OSError, subprocess.SubprocessError):
            return None
        kinds = p.stdout.split()
        return None if p.returncode != 0 or not kinds else "audio" in kinds

    def run(self):
        backoff = 5
        while not stop.is_set():
            started = time.monotonic()
            try:
                self.spawned_at = time.time()  # not last_audio: a decoder that dies at once must not look like hearing
                self.proc = self.spawn()
                self.loop()
            except Exception as e:  # noqa: BLE001 — log and restart
                print(f"[{self.id}] {type(e).__name__}: {e}", flush=True)
            finally:
                self.kill()
            for ev in self.close_all():  # no audio while the decoder is down: end what was sounding
                try:  # outside the try above: a failing disk must not end this thread for good (PY-8)
                    self.emit(ev)
                except Exception as e:  # noqa: BLE001
                    print(f"[{self.id}] couldn't write the end of {ev['id']}: {type(e).__name__}: {e}", flush=True)
            self.restart_clock()  # time restarts with the next stream
            if stop.is_set():
                break
            if time.monotonic() - started >= HEALTHY_RUN_S:  # loop() only ends by raising: reset here, not after it
                backoff = 5
            self.m["restarts"] += 1
            # A decoder that gave no audio at all: a stream without an audio track (a camera with no microphone, or
            # its audio turned off) would otherwise restart every minute forever. Say so, and ask less often; the
            # deaf alert keeps firing, since nothing can be heard there.
            if self.last_audio < self.spawned_at and self.has_audio() is False:
                wait = min(self.no_audio_wait * 2, NO_AUDIO_WAIT_S) if self.no_audio_wait else NO_AUDIO_FIRST_S
                if self.no_audio_wait and not self.no_audio_track:  # the second answer in a row: believe it
                    print(f"[{self.id}] its stream {self.stream} has no audio track, so nothing can be heard there: "
                          f"asking again less and less often, up to every {NO_AUDIO_WAIT_S}s (turn Sound off for this "
                          "camera if it has no microphone)", flush=True)
                    self.no_audio_track = True
                self.no_audio_wait = wait
                stop.wait(wait)
                continue
            self.no_audio_track = False
            self.no_audio_wait = 0
            print(f"[{self.id}] restarting audio decoder in {backoff}s", flush=True)
            stop.wait(backoff)
            backoff = min(backoff * 2, 60)

    def stalled(self, now: float) -> bool:
        """A running decoder with no audio for STALL_S (counted from its start until the first chunk)."""
        return self.proc is not None and now - max(self.last_audio, self.spawned_at) > STALL_S

    def kill(self):
        if self.proc and self.proc.poll() is None:
            self.proc.kill()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
        self.proc = None

    def loop(self):
        start = None
        got = 0  # samples since `start`: the stream's own clock, so chunk arrival jitter doesn't skew beep timing
        while not stop.is_set():
            buf = self.proc.stdout.read(CHUNK * 2)
            if not buf or len(buf) < CHUNK * 2:
                raise RuntimeError("audio decoder ended")
            now = time.time()
            self.last_audio = now
            if self.no_audio_track:
                print(f"[{self.id}] its stream {self.stream} has audio now", flush=True)
                self.no_audio_track = False
            x = np.frombuffer(buf, np.int16).astype(np.float32) / 32768
            if start is not None and abs(start + got / sc.SR - now) > 5:  # audio stalled or jumped: start over
                for ev in self.close_all():
                    self.emit(ev)
                self.restart_clock()
                start = None
            if start is None:
                start, got = now - len(x) / sc.SR, 0
            rms = float(np.sqrt(np.mean(x * x)) + 1e-9)
            self.rms_dbfs = 0.9 * self.rms_dbfs + 0.1 * 20 * np.log10(rms) if self.rms_dbfs > -119 else 20 * np.log10(rms)
            for ev in self.hear(x, start + got / sc.SR):
                self.emit(ev)
            got += len(x)

    def emit(self, ev: dict):
        with self.emit_lock:
            self._emit(ev)

    def _emit(self, ev: dict):
        if ev["type"] == "start":
            # The frame is fetched on its own thread: go2rtc can take up to 10 s, and while this thread waited the
            # audio pipe wasn't read, the stream clock fell behind and the jump check ended the alarm, so one alarm
            # became two moments and two urgent pushes (PY-9). The record names the file now; the app looks for it
            # when the picture is asked for.
            self.snapshots[ev["id"]] = self.writer.snapshot_path(ev["id"], ev["start"])
            counts = self.m["alarms"]
            counts[ev["label"]] = counts.get(ev["label"], 0) + 1
        snap = self.snapshots.get(ev["id"])
        if snap:
            ev = {**ev, "snapshot": snap}
        if ev["type"] == "end":
            self.snapshots.pop(ev["id"], None)
        self.writer.event({**ev, "zones": [], "current": [], "dwelled": [], "kind": "sound"})
        if ev["type"] == "start":  # after the record is written: no thread to spare (TasksMax) must never lose an alarm
            try:
                threading.Thread(target=self.writer.snapshot, args=(ev["id"], ev["start"], self.stream, self.id),
                                 name=f"snapshot-{ev['id']}", daemon=True).start()
            except RuntimeError as e:
                print(f"[{self.id}] no picture for {ev['id']}: {e}", flush=True)
        if ev["type"] == "heard":
            return  # an open alarm still heard (the app's reminder reads it): once every HEARD_EVERY_S, not logged
        extra = f" score {ev['score']}" if "score" in ev and ev["label"] not in ("smoke_alarm", "co_alarm") else ""
        print(f"[{self.id}] {ev['type']} {ev['label']} {ev['id']} level {ev.get('level')} dBFS{extra}", flush=True)


def write_metrics(cams: list[Listener]):
    lines = ["# TYPE porchlight_sound_last_audio_timestamp_seconds gauge", "# TYPE porchlight_sound_level_dbfs gauge",
             "# TYPE porchlight_sound_tone_peak_dbfs gauge", "# TYPE porchlight_sound_restarts_total counter",
             "# TYPE porchlight_sound_alarms_total counter", "# TYPE porchlight_sound_no_audio_track gauge"]
    for c in cams:
        lab = f'camera="{c.id}"'
        lines += [f"porchlight_sound_last_audio_timestamp_seconds{{{lab}}} {c.last_audio:.0f}",
                  f"porchlight_sound_level_dbfs{{{lab}}} {c.rms_dbfs:.1f}",
                  f"porchlight_sound_tone_peak_dbfs{{{lab}}} {c.detector.peak_dbfs:.1f}",
                  f"porchlight_sound_restarts_total{{{lab}}} {c.m['restarts']}",
                  f"porchlight_sound_no_audio_track{{{lab}}} {int(c.no_audio_track)}"]
        c.detector.peak_dbfs = -120.0  # loudest since the last write
        for kind in ("smoke_alarm", "co_alarm"):
            lines.append(f'porchlight_sound_alarms_total{{{lab},kind="{kind}"}} {c.m["alarms"].get(kind, 0)}')
    try:
        tmp = METRICS.with_suffix(".tmp")
        tmp.write_text("\n".join(lines) + "\n")
        os.replace(tmp, METRICS)
    except OSError as e:
        print(f"metrics: {e}", flush=True)


def alarm_cameras(cfg: dict) -> list[dict]:
    """The cameras this service listens to: smoke / CO only. Glass / bark ("sounds") belong to porchlight-heard."""
    return [c for c in cfg.get("cameras", []) if c.get("sound") and sound_stream(c)]


def sound_fingerprint(cfg: dict) -> str:
    return json.dumps(sorted((c["id"], sound_stream(c)) for c in cfg.get("cameras", []) if c.get("sound")))


def config_changed(since: str) -> bool:
    try:
        with open(CONFIG) as f:
            return sound_fingerprint(json.load(f)) != since
    except (OSError, ValueError):
        return False


def main():
    while WATCH_CONFIG and not os.path.exists(CONFIG):  # container start: the app writes it first
        time.sleep(2)
    cfg = json.load(open(CONFIG))
    fp = sound_fingerprint(cfg)
    cams_cfg = alarm_cameras(cfg)
    if not cams_cfg:
        print("no camera has `sound`; nothing to do", flush=True)
        while not config_changed(fp):  # stay up (no restart loop) until a camera turns it on
            time.sleep(5)
        print("config changed: restarting", flush=True)
        return
    writer = Writer(STATE)
    writer.prune()
    for rid in writer.close_orphans():
        print(f"closed {rid}: left open by the last run", flush=True)
    cams = [Listener(c, writer) for c in cams_cfg]
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    for c in cams:
        c.start()
    print(f"listening for smoke and CO alarms on {', '.join(f'{c.id} ({c.stream})' for c in cams)}", flush=True)
    last_prune = time.time()
    while not stop.wait(15):
        for c in cams:  # stall watchdog: a decoder that stops producing audio is killed (its thread restarts it)
            if c.stalled(time.time()):
                print(f"[{c.id}] no audio for {STALL_S}s, killing decoder", flush=True)
                c.kill()
        write_metrics(cams)
        if config_changed(fp):
            print("config changed: restarting with the new cameras", flush=True)
            stop.set()
            break
        if time.time() - last_prune > 86400:
            writer.prune()
            last_prune = time.time()
    for c in cams:
        c.kill()
    for c in cams:  # let each thread close its open alarms before the process exits
        c.join(timeout=5)


if __name__ == "__main__":
    main()
