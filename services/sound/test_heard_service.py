"""Tests for the glass / bark service, porchlight-heard (run: python3 -m unittest test_heard_service.py).

No model: a fake YAMNet whose scores follow the audio's loudness. The real one is checked against TensorFlow in
docs/sound-classes.md.
"""
import contextlib
import io
import json
import re
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

import numpy as np

import porchlight_heard as ph
import porchlight_sound as ps

T = 1792090000.0
CAM = {"id": "front_porch", "record": {"stream": "porch_cam"}}
ROOT = Path(__file__).resolve().parent.parent.parent


class LoudModel:
    """Every window with a loud frame is glass and a bark at 0.95."""

    def __init__(self, block: threading.Event | None = None):
        self.block = block

    def __call__(self, patches):
        if self.block is not None:
            self.block.wait(30)  # a model stuck in inference
        out = np.zeros((len(patches), 521), np.float32)
        loud = patches.mean(axis=2).max(axis=1) > 0
        out[loud, 435] = out[loud, 437] = out[loud, 70] = 0.95
        return out


def glass_audio():
    rng = np.random.default_rng(0)
    return np.concatenate([rng.standard_normal(3 * 16000) * 0.0003, rng.standard_normal(4800) * 0.3,
                           rng.standard_normal(16000) * 0.0003]).astype(np.float32)


def unit(name: str) -> dict:
    out = {}
    for line in (ROOT / "deploy" / name).read_text().splitlines():
        if "=" in line and not line.startswith("#"):
            k, v = line.split("=", 1)
            out.setdefault(k.strip(), v.strip())
    return out


class HeardTest(unittest.TestCase):
    def test_rules_from_the_config(self):
        self.assertEqual(ph.heard_rules(CAM), {})
        r = ph.heard_rules({**CAM, "sounds": {"labels": ["glass_break", "dog_bark"], "thresholds": {"dog_bark": 0.8}, "minDbfs": {"dog_bark": -40}}})
        self.assertEqual(r["glass_break"], ph.scl.RULES["glass_break"])
        self.assertEqual((r["dog_bark"].threshold, r["dog_bark"].min_dbfs, r["dog_bark"].span), (0.8, -40.0, ph.scl.RULES["dog_bark"].span))
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(ph.heard_rules({**CAM, "sounds": {"labels": ["gunshot"]}}), {})
        self.assertIn("unknown sound", out.getvalue())

    def test_which_cameras_and_what_restarts_it(self):
        porch = {**CAM, "sound": True}
        yard = {"id": "back_yard", "record": {"stream": "yard_cam_sub"}, "sounds": {"labels": ["glass_break"]}}
        cfg = {"cameras": [porch, yard, {"id": "x", "sounds": {"labels": ["gunshot"]}, "live": {"full": "x"}}]}
        self.assertEqual([c["id"] for c in ph.heard_cameras(cfg)], ["back_yard"])  # smoke-only porch isn't its business
        fps = {ph.heard_fingerprint(c) for c in (cfg, {"cameras": [porch]}, {"cameras": [{**porch, "sounds": {"labels": ["dog_bark"]}}]},
                                                     {"cameras": [{**yard, "sounds": {"labels": ["glass_break"], "thresholds": {"glass_break": 0.7}}}]})}
        self.assertEqual(len(fps), 4)
        self.assertEqual(ph.heard_fingerprint({"cameras": [porch]}), ph.heard_fingerprint({"cameras": [{**porch, "sound": False}]}))

    def test_glass_is_written_in_its_own_folder_like_an_alarm(self):
        root = Path(tempfile.mkdtemp())
        w = ps.Writer(root)
        w.snapshot = lambda rec_id, start, stream, camera=None: None
        lis = ph.HeardListener({**CAM, "sounds": {"labels": ["glass_break"]}}, w, LoudModel())
        x = glass_audio()
        with contextlib.redirect_stdout(io.StringIO()):
            for i in range(0, len(x), 8000):
                for ev in lis.hear(x[i:i + 8000], T + i / 16000):
                    lis.emit(ev)
            for ev in lis.close_all():
                lis.emit(ev)
        lines = [json.loads(x) for x in (root / "events" / "2026-10-15.jsonl").read_text().splitlines()]
        self.assertEqual([(x["type"], x["label"], x["kind"]) for x in lines], [("start", "glass_break", "sound"), ("end", "glass_break", "sound")])
        self.assertEqual(lines[0]["snapshot"], f"2026-10-15/{lines[0]['id']}.jpg")
        self.assertEqual(lis.m["alarms"], {"glass_break": 1})
        self.assertGreater(lis.heard_at, 0)
        lis.restart_clock()
        self.assertIsNone(lis.classes.t0)

    def test_the_supervised_decoder_loop_runs_glass_and_ends_it_when_the_stream_drops(self):
        """Through porchlight_sound.Listener.run (the alarm service's own supervision): a fake ffmpeg sends a glass
        break then ends; the event starts, and the decoder's end closes it before the restart backoff."""
        root = Path(tempfile.mkdtemp())
        w = ps.Writer(root)
        w.snapshot = lambda rec_id, start, stream, camera=None: None
        lis = ph.HeardListener({**CAM, "sounds": {"labels": ["glass_break"]}}, w, LoudModel())
        pcm = (np.clip(glass_audio(), -1, 1) * 32767).astype(np.int16).tobytes()
        waits = []

        class FakeStop:
            def is_set(self):
                return len(waits) >= 1

            def wait(self, s):
                waits.append(s)

        class Proc:
            def __init__(self):
                self.data = pcm
                self.stdout = self

            def read(self, n):
                out, self.data = self.data[:n], self.data[n:]
                return out

            def poll(self):
                return 0

        lis.spawn = Proc
        old = ps.stop
        ps.stop = FakeStop()
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                lis.run()
        finally:
            ps.stop = old
        lines = [json.loads(x) for x in next((root / "events").iterdir()).read_text().splitlines()]
        self.assertEqual([(x["type"], x["label"]) for x in lines], [("start", "glass_break"), ("end", "glass_break")])
        self.assertIsNone(lis.classes.t0)  # a fresh clock for the next stream

    def test_a_hung_model_ends_the_process(self):
        """Glass / barks must not go quietly dead: a model stuck in one inference makes the service exit (70), so
        systemd restarts it with backoff (heard_up was 1 forever with a hung child before, PR 64 third review)."""
        block = threading.Event()
        lis = ph.HeardListener({**CAM, "sounds": {"labels": ["glass_break"]}}, ps.Writer(Path(tempfile.mkdtemp())), LoudModel(block))
        x = glass_audio()
        th = threading.Thread(target=lambda: [lis.hear(x[i:i + 8000], T + i / 16000) for i in range(0, len(x), 8000)], daemon=True)
        th.start()
        self.assertTrue(_wait(lambda: lis.busy_since is not None and lis.classes.windows > 0 or lis.busy_since is not None))
        exits = []
        old_metrics = ph.METRICS
        ph.METRICS = Path(tempfile.mkdtemp()) / "heard.prom"
        try:
            with contextlib.redirect_stdout(io.StringIO()) as out:
                ph.check_hung([lis], exit=exits.append)
                self.assertEqual(exits, [])  # busy, but not for long
                lis.busy_since -= ph.HANG_S + 1
                ph.check_hung([lis], exit=exits.append)
            self.assertEqual(exits, [70])
            self.assertIn("exiting to restart", out.getvalue())
            self.assertIn('porchlight_sound_heard_up{camera="front_porch"} 0', ph.METRICS.read_text())
        finally:
            ph.METRICS = old_metrics
            block.set()
            th.join(5)

    def test_metrics_never_claim_smoke_or_co(self):
        """A glass-only camera with no audio fires PorchlightGlassBarkDeaf, never PorchlightSoundDeaf ("smoke / CO
        detection is off") nor PorchlightSmokeAlarm: this textfile has none of the sound service's metrics."""
        lis = ph.HeardListener({"id": "kitchen", "live": {"full": "kitchen_panel"}, "sounds": {"labels": ["glass_break", "dog_bark"]}},
                               ps.Writer(Path(tempfile.mkdtemp())), LoudModel())
        lis.m["alarms"] = {"dog_bark": 7}
        lis.classes.peak = {"dog_bark": 0.42}
        old = ph.METRICS
        ph.METRICS = Path(tempfile.mkdtemp()) / "heard.prom"
        try:
            ph.write_metrics([lis])
            text = ph.METRICS.read_text()
        finally:
            ph.METRICS = old
        self.assertIn('porchlight_heard_last_audio_timestamp_seconds{camera="kitchen"} 0', text)
        self.assertIn('porchlight_sound_heard_total{camera="kitchen",kind="dog_bark"} 7', text)
        self.assertIn('porchlight_sound_class_peak{camera="kitchen",kind="dog_bark"} 0.420', text)
        self.assertIn('porchlight_sound_heard_up{camera="kitchen"} 0', text)
        self.assertNotIn("porchlight_sound_last_audio", text)
        self.assertNotIn("porchlight_sound_alarms_total", text)
        self.assertEqual(lis.classes.peak, {})

    def test_no_model_waits_for_a_change_instead_of_crash_looping(self):
        cfg_path = Path(tempfile.mkdtemp()) / "porchlight.json"
        cfg = {"cameras": [{**CAM, "sounds": {"labels": ["glass_break"]}}]}
        cfg_path.write_text(json.dumps(cfg))
        old = ph.CONFIG, ph.YAMNET, ph.METRICS
        ph.CONFIG, ph.YAMNET, ph.METRICS = str(cfg_path), "/nonexistent/yamnet.xml", cfg_path.parent / "heard.prom"
        done = threading.Event()
        result = []
        try:
            with contextlib.redirect_stdout(io.StringIO()) as out:
                th = threading.Thread(target=lambda: (result.append(ph.wait_for_change(ph.heard_fingerprint(cfg), "glass / bark off: no model", cfg["cameras"])), done.set()), daemon=True)
                th.start()
                time.sleep(0.3)
                self.assertFalse(done.is_set())
                cfg_path.write_text(json.dumps({"cameras": []}))
                self.assertTrue(done.wait(12))
        finally:
            ph.CONFIG, ph.YAMNET, ph.METRICS = old
        self.assertEqual(result, [True])
        self.assertIn("config or model changed: starting over", out.getvalue())

    def test_its_own_container_so_it_can_never_starve_smoke_and_co(self):
        """The public tree's compose file: heard and sound are separate containers, each with its own caps."""
        text = (ROOT / "docker/compose.yml").read_text()
        blocks = {m.group(1): m.group(2) for m in re.finditer(r"^  (\w+):\n((?:    .*\n|\n)*)", text, re.M)}
        for name in ("heard", "sound"):
            self.assertIn(f'command: ["{name}"]', blocks[name])
            self.assertRegex(blocks[name], r"mem_limit: \d+m")
            self.assertRegex(blocks[name], r"pids_limit: \d+")

    @unittest.skipUnless((ROOT / "deploy").is_dir(), "deploy/ stays private (not in the public export)")
    def test_its_own_unit_so_it_can_never_starve_smoke_and_co(self):
        """PR 64 third review: in one unit, glass-only cameras' decoders and YAMNet shared TasksMax / memory with the
        smoke / CO decoder, and a second glass camera could lock it out. Two units, two cgroups, two budgets."""
        heard, sound = unit("heard/porchlight-heard.service"), unit("sound/porchlight-sound.service")
        self.assertIn("porchlight_heard.py", heard["ExecStart"])
        self.assertIn("porchlight_sound.py", sound["ExecStart"])
        self.assertNotIn("heard", sound["ExecStart"])
        self.assertEqual((heard["StateDirectory"], sound["StateDirectory"]), ("porchlight-heard", "porchlight-sound"))
        self.assertTrue(heard["MemoryMax"] and heard["TasksMax"])
        self.assertGreater(int(heard.get("Nice", 0)), int(sound.get("Nice", 0)))  # smoke / CO first for the CPU too
        self.assertIn("porchlight_heard.prom", heard["Environment"] + "".join((ROOT / "deploy/heard/porchlight-heard.service").read_text()))
        install = (ROOT / "deploy/porchlight/install.sh").read_text()
        self.assertIn("service_up heard ", install)
        self.assertNotIn("service_up sound services/sound/*.py", install)  # a glass change never restarts smoke / CO


class FinalReviewTest(unittest.TestCase):
    """PR 64 final review: stale metrics, restarts in place, pauses, audio-only decoder."""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.old = (ph.CONFIG, ph.METRICS, ph.YAMNET, ph.PAUSE)
        ph.METRICS = self.dir / "porchlight_heard.prom"
        ph.YAMNET = str(self.dir / "yamnet.xml")  # not there
        ph.stop.clear()

    def tearDown(self):
        ph.CONFIG, ph.METRICS, ph.YAMNET, ph.PAUSE = self.old
        ph.stop.clear()

    def config(self, cfg: dict):
        p = self.dir / "porchlight.json"
        p.write_text(json.dumps(cfg))
        ph.CONFIG = str(p)
        return p

    def run_main(self, then=None, after=0.5):
        """main() on this thread (it installs signal handlers); `then` runs after `after` s, else it is stopped."""
        threading.Timer(after, then or ph.stop.set).start()
        with contextlib.redirect_stdout(io.StringIO()) as out:
            got = ph.main()
        return got, out.getvalue()

    def series(self) -> list[str]:
        return [x for x in ph.METRICS.read_text().splitlines() if x and not x.startswith("#")]

    def test_no_camera_empties_a_stale_textfile(self):
        """Glass turned off on the last camera: the frozen last-audio line must go, or GlassBarkDeaf fires for good."""
        ph.METRICS.write_text('porchlight_heard_last_audio_timestamp_seconds{camera="back_yard"} 1792090000\n')
        self.config({"cameras": [{**CAM, "sound": True}]})
        got, _ = self.run_main()
        self.assertIsNone(got)
        self.assertEqual(self.series(), [])

    def test_no_model_says_so_per_camera_and_nothing_else(self):
        ph.METRICS.write_text('porchlight_heard_last_audio_timestamp_seconds{camera="front_porch"} 1792090000\n')
        self.config({"cameras": [{**CAM, "sounds": {"labels": ["glass_break"]}}]})
        got, out = self.run_main()
        self.assertEqual(self.series(), ['porchlight_heard_model_loaded{camera="front_porch"} 0'])
        self.assertIn("glass / bark off: no model", out)

    def test_a_config_change_starts_over_in_place(self):
        """main() reports "restart" and run() re-execs the same process: systemd counts no restart, so RestartSteps'
        backoff (up to 300 s) is never climbed by settings changes."""
        p = self.config({"cameras": [{**CAM, "sound": True}]})
        got, out = self.run_main(lambda: p.write_text(json.dumps({"cameras": [{**CAM, "sounds": {"labels": ["dog_bark"]}}]})), 0.3)
        self.assertEqual(got, "restart")
        self.assertIn("starting over", out)
        calls = []
        old = ph.main
        ph.main = lambda: "restart"
        try:
            ph.run(execv=lambda path, argv: calls.append((path, argv)))
            self.assertEqual(calls, [(sys.executable, [sys.executable, *sys.argv])])
            ph.main = lambda: None  # asked to stop: a plain exit, no exec
            ph.run(execv=lambda path, argv: calls.append((path, argv)))
            self.assertEqual(len(calls), 1)
        finally:
            ph.main = old

    def pause_file(self, cams, at=None):
        p = self.dir / "pause.json"
        p.write_text(json.dumps({"at": time.time() if at is None else at, "paused": {c: T for c in cams}}))
        return ph.Pause(p)

    def test_a_camera_paused_while_its_people_are_home_keeps_nothing(self):
        root = Path(tempfile.mkdtemp())
        w = ps.Writer(root)
        w.snapshot = lambda rec_id, start, stream, camera=None: None
        cam = {**CAM, "sounds": {"labels": ["glass_break"]}}
        lis = ph.HeardListener(cam, w, LoudModel(), self.pause_file(["front_porch"]))
        x = glass_audio()
        with contextlib.redirect_stdout(io.StringIO()):
            evs = [e for i in range(0, len(x), 8000) for e in lis.hear(x[i:i + 8000], T + i / 16000)]
        self.assertEqual(evs, [])
        self.assertTrue(lis.is_paused)
        ph.write_metrics([lis])
        lines = self.series()
        self.assertFalse(any(x.startswith("porchlight_heard_last_audio") for x in lines), lines)  # quiet on purpose
        self.assertIn('porchlight_heard_paused{camera="front_porch"} 1', lines)
        # a stale file (the app is down) pauses nothing
        lis2 = ph.HeardListener(cam, w, LoudModel(), self.pause_file(["front_porch"], at=time.time() - 600))
        with contextlib.redirect_stdout(io.StringIO()):
            evs = [e for i in range(0, len(x), 8000) for e in lis2.hear(x[i:i + 8000], T + i / 16000)]
        self.assertEqual([e["type"] for e in evs], ["start"])

    def test_a_pause_ends_what_was_open(self):
        w = ps.Writer(Path(tempfile.mkdtemp()))
        cam = {**CAM, "sounds": {"labels": ["glass_break"]}}
        p = self.dir / "pause.json"
        p.write_text(json.dumps({"at": time.time(), "paused": {}}))
        pause = ph.Pause(p)
        lis = ph.HeardListener(cam, w, LoudModel(), pause)
        x = glass_audio()
        with contextlib.redirect_stdout(io.StringIO()):
            evs = [e for i in range(0, len(x), 8000) for e in lis.hear(x[i:i + 8000], T + i / 16000)]
            self.assertEqual([e["type"] for e in evs], ["start"])
            p.write_text(json.dumps({"at": time.time(), "paused": {"front_porch": T}}))
            pause.checked = 0  # re-read now rather than within 5 s
            ended = lis.hear(x[:8000], T + 100)
        self.assertEqual([(e["type"], e["id"]) for e in ended], [("end", evs[0]["id"])])

    def test_the_decoder_asks_go2rtc_for_audio_only(self):
        """-allowed_media_types audio: go2rtc never sends this reader the 1080p video. The smoke / CO decoder too since
        the public review (5.3): it used to pull the whole stream to drop the video."""
        seen = []
        old = ph.subprocess.Popen
        ph.subprocess.Popen = lambda args, **kw: seen.append(args)
        try:
            ph.HeardListener({**CAM, "sounds": {"labels": ["glass_break"]}}, ps.Writer(Path(tempfile.mkdtemp())), LoudModel()).spawn()
            ps.Listener({**CAM, "sound": True}, ps.Writer(Path(tempfile.mkdtemp()))).spawn()
        finally:
            ph.subprocess.Popen = old
        heard, sound = seen
        for args in (heard, sound):
            self.assertEqual(args[args.index("-allowed_media_types") + 1], "audio")
            self.assertLess(args.index("-allowed_media_types"), args.index("-i"))
            self.assertIn("-vn", args)
            self.assertEqual(args[args.index("-i") + 1], ps.GO2RTC_RTSP + CAM["record"]["stream"])

    @unittest.skipUnless((ROOT / "deploy").is_dir(), "deploy/ stays private (not in the public export)")
    def test_install_fingerprint_covers_everything_heard_runs(self):
        install = (ROOT / "deploy/porchlight/install.sh").read_text()
        line = next(x for x in install.splitlines() if x.startswith("service_up heard "))
        for f in ("porchlight_heard.py", "sound_classes.py", "porchlight_sound.py", "sound_core.py"):
            self.assertIn(f"services/sound/{f}", line)


def _wait(cond, seconds=10.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if cond():
            return True
        time.sleep(0.02)
    return False


if __name__ == "__main__":
    unittest.main()
