#!/usr/bin/env python3
"""Recorder for container installs: one ffmpeg per recorded camera, plus the upkeep pass every minute.

On the reference install systemd does this (a recorder unit per camera + an upkeep timer). In a container there is no
systemd, so this process is the single supervisor (hard rule 2): exactly one ffmpeg per camera, restarted with backoff
when it exits, restarted when that camera's settings change, stopped when the camera goes. The container's memory and
pid limits are the hard caps. The ffmpeg command is the same as deploy/recorder/porchlight-record@.service.

Config is re-read when the file changes (the app rewrites it when a camera is added in the app).
"""
import importlib.util
import json
import os
import signal
import subprocess
import sys
import time

CONFIG = os.environ.get("PORCHLIGHT_CONFIG", "/etc/porchlight/porchlight.json")
GO2RTC_RTSP = os.environ.get("PORCHLIGHT_GO2RTC_RTSP", "rtsp://127.0.0.1:8554/")
MAINT = os.environ.get("PORCHLIGHT_RECORDER_MAINT", os.path.join(os.path.dirname(__file__), "..", "..", "deploy", "recorder", "upkeep.py"))
BACKOFF_MIN, BACKOFF_MAX = 5.0, 300.0  # same steps as the systemd unit: a failing camera gets quiet time
STABLE_S = 60.0  # a child that ran this long resets its backoff


def ffmpeg_args(stream: str, folder: str) -> list:
    return [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "warning",
        "-rtsp_transport", "tcp", "-timeout", "10000000", "-i", GO2RTC_RTSP + stream,
        "-map", "0:v", "-map", "0:a?", "-c:v", "copy", "-c:a", "aac", "-b:a", "64k",
        "-f", "hls", "-hls_time", "10", "-hls_list_size", "6", "-hls_flags", "omit_endlist+temp_file",
        "-strftime", "1", "-strftime_mkdir", "1", "-hls_segment_filename", f"{folder}/%Y-%m-%d/%H/%M-%S.ts",
        f"{folder}/live.m3u8",
    ]


def wanted(cfg: dict) -> dict:
    """camera id -> ffmpeg command, for every camera with `record`."""
    root = cfg.get("recordingsDir", "/media/porchlight/recordings")
    return {c["id"]: ffmpeg_args(c["record"]["stream"], os.path.join(root, c["id"])) for c in cfg.get("cameras", []) if c.get("record")}


class Supervisor:
    def __init__(self, spawn=None, clock=time.monotonic, log=print):
        self.spawn = spawn or (lambda cmd: subprocess.Popen(cmd, env={**os.environ, "TZ": "UTC"}, stdin=subprocess.DEVNULL))
        self.clock = clock
        self.log = log
        self.children = {}  # cid -> {"cmd", "proc", "started", "backoff", "next"}

    def sync(self, want: dict) -> None:
        for cid in list(self.children):
            if cid not in want or self.children[cid]["cmd"] != want[cid]:
                self.log(f"{cid}: {'settings changed' if cid in want else 'no longer recorded'}, stopping its recorder")
                self._stop(self.children.pop(cid))
        for cid, cmd in want.items():
            if cid not in self.children:
                os.makedirs(cmd[-1].rsplit("/", 1)[0], exist_ok=True)
                self.children[cid] = {"cmd": cmd, "proc": None, "started": 0.0, "backoff": BACKOFF_MIN, "next": 0.0}
        self.tick()

    def tick(self) -> None:
        now = self.clock()
        for cid, c in self.children.items():
            p = c["proc"]
            if p is not None and p.poll() is None:
                continue
            if p is not None:  # it exited: wait, longer each time it dies quickly
                ran = now - c["started"]
                c["backoff"] = BACKOFF_MIN if ran >= STABLE_S else min(BACKOFF_MAX, c["backoff"] * 2)
                c["next"] = now + (BACKOFF_MIN if ran >= STABLE_S else c["backoff"])
                self.log(f"{cid}: recorder exited ({p.returncode}) after {ran:.0f}s, again in {c['next'] - now:.0f}s")
                c["proc"] = None
            if now >= c["next"]:
                c["proc"] = self.spawn(c["cmd"])
                c["started"] = now

    def restart(self, cid: str) -> None:
        """Upkeep's watchdog: stale segments. Restart now, no backoff."""
        c = self.children.get(cid)
        if not c:
            return
        self._stop(c)
        c["proc"], c["next"], c["backoff"] = None, 0.0, BACKOFF_MIN
        self.tick()

    def uptime(self, cid: str) -> float:
        c = self.children.get(cid)
        return self.clock() - c["started"] if c and c["proc"] is not None else 0.0

    def stop_all(self) -> None:
        for c in self.children.values():
            self._stop(c)
        self.children.clear()

    @staticmethod
    def _stop(c: dict) -> None:
        p = c.get("proc")
        if p is None or p.poll() is not None:
            return
        p.terminate()
        try:
            p.wait(timeout=5)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()


def load_maint():
    spec = importlib.util.spec_from_file_location("maint", MAINT)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def main() -> None:
    maint = load_maint()
    sup = Supervisor()
    stop = []
    signal.signal(signal.SIGTERM, lambda *_: stop.append(1))
    signal.signal(signal.SIGINT, lambda *_: stop.append(1))
    seen_mtime, next_maint = None, time.monotonic() + 60
    while not stop:
        try:
            mtime = os.stat(CONFIG).st_mtime
            if mtime != seen_mtime:
                with open(CONFIG) as f:
                    sup.sync(wanted(json.load(f)))
                seen_mtime = mtime
        except (OSError, ValueError, KeyError) as e:
            print(f"config unreadable, keeping current recorders: {e}", file=sys.stderr)
        sup.tick()
        if time.monotonic() >= next_maint:
            next_maint = time.monotonic() + 60
            try:
                maint.main(restart=sup.restart, uptime=sup.uptime, settle=lambda cid: None)
            except Exception as e:  # upkeep must never take the recorders down
                print(f"upkeep failed: {e}", file=sys.stderr)
        time.sleep(1)
    sup.stop_all()


if __name__ == "__main__":
    main()
