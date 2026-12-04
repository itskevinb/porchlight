"""Tests for the sound service's I/O glue (run: python3 -m unittest test_sound_service.py)."""
import contextlib
import io
import json
import threading
import tempfile
import unittest
from pathlib import Path

import porchlight_sound as ps

T = 1792090000.0


class ServiceTest(unittest.TestCase):
    def test_stream_choice(self):
        self.assertEqual(ps.sound_stream({"record": {"stream": "porch_cam"}, "detect": {"stream": "x"}}), "porch_cam")
        self.assertEqual(ps.sound_stream({"detect": {"stream": "x"}, "live": {"full": "y"}}), "x")
        self.assertEqual(ps.sound_stream({"live": {"full": "y"}}), "y")

    def test_events_carry_the_snapshot_and_kind(self):
        root = Path(tempfile.mkdtemp())
        w = ps.Writer(root)
        w.snapshot = lambda rec_id, start, stream, camera=None: f"2026-10-15/{rec_id}.jpg"
        lis = ps.Listener({"id": "front_porch", "record": {"stream": "porch_cam"}}, w)
        base = {"id": "a1", "camera": "front_porch", "label": "smoke_alarm", "start": T, "score": 1.0, "box": [0, 0, 1, 1]}
        lis.emit({**base, "type": "start", "level": -20})
        lis.emit({**base, "type": "end", "end": T + 30})
        lines = [json.loads(x) for x in (root / "events" / "2026-10-15.jsonl").read_text().splitlines()]
        self.assertEqual([x["type"] for x in lines], ["start", "end"])
        self.assertTrue(all(x["snapshot"] == "2026-10-15/a1.jpg" and x["kind"] == "sound" and x["zones"] == [] for x in lines))
        self.assertEqual(lis.m["alarms"], {"smoke_alarm": 1})
        self.assertEqual(lis.snapshots, {})

    def test_fingerprint_follows_sound_cameras(self):
        a = ps.sound_fingerprint({"cameras": [{"id": "p", "sound": True, "record": {"stream": "s"}}, {"id": "k"}]})
        b = ps.sound_fingerprint({"cameras": [{"id": "p", "record": {"stream": "s"}}]})
        self.assertNotEqual(a, b)


    def test_backoff_resets_after_a_healthy_run(self):
        """Decoder runs of 1 s, 1 s, 1 s, 10 min, 1 s: waits 5, 10, 20, then back to 5, then 10."""
        runs = iter([1, 1, 1, 600, 1])
        clock = [0.0]
        waits = []

        class FakeStop:
            def is_set(self):
                return len(waits) >= 5

            def wait(self, s):
                waits.append(s)

        lis = ps.Listener({"id": "front_porch", "record": {"stream": "porch_cam"}}, ps.Writer(Path(tempfile.mkdtemp())))
        lis.spawn = lambda: None
        lis.has_audio = lambda: None  # go2rtc can't say: the usual backoff

        def loop():
            clock[0] += next(runs)
            raise RuntimeError("audio decoder ended")

        lis.loop = loop
        old_stop, old_mono = ps.stop, ps.time.monotonic
        ps.stop, ps.time.monotonic = FakeStop(), lambda: clock[0]
        try:
            lis.run()
        finally:
            ps.stop, ps.time.monotonic = old_stop, old_mono
        self.assertEqual(waits, [5, 10, 20, 5, 10])
        self.assertEqual(lis.m["restarts"], 5)


    def run_cycles(self, lis, chunks_per_run, cycles=3):
        """Drive run() with decoders that each give `chunks_per_run` half-second chunks, then end."""
        waits = []

        class FakeStop:
            def is_set(self):
                return len(waits) >= cycles

            def wait(self, s):
                waits.append(s)

        class Proc:
            def __init__(self):
                self.left = chunks_per_run
                self.stdout = self

            def read(self, n):
                if self.left <= 0:
                    return b""
                self.left -= 1
                return bytes(n)

            def poll(self):
                return 0

        lis.spawn = Proc
        if "has_audio" not in vars(lis):  # never a real ffprobe from a test
            lis.has_audio = lambda: None
        old = ps.stop
        ps.stop = FakeStop()
        try:
            lis.run()
        finally:
            ps.stop = old
        return waits

    def test_a_decoder_that_gives_no_audio_never_stamps_last_audio(self):
        """PY-2: last_audio used to be set at spawn, so a crash-looping decoder kept SoundDeaf from ever firing."""
        lis = ps.Listener({"id": "front_porch", "record": {"stream": "porch_cam"}}, ps.Writer(Path(tempfile.mkdtemp())))
        self.run_cycles(lis, chunks_per_run=0)
        self.assertEqual(lis.last_audio, 0.0)
        self.assertEqual(lis.m["restarts"], 3)
        self.assertGreater(lis.spawned_at, 0)

    # Public review 5.3: a camera whose stream has no audio track restarted its decoder every minute, forever.
    def test_a_stream_with_no_audio_track_is_asked_again_every_few_minutes_and_says_so(self):
        lis = ps.Listener({"id": "panel", "record": {"stream": "panel_cam"}}, ps.Writer(Path(tempfile.mkdtemp())))
        asked = []
        lis.has_audio = lambda: asked.append(1) or False
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            waits = self.run_cycles(lis, chunks_per_run=0, cycles=9)
        # asked again 5 s later first (PR 75 review: one answer while go2rtc sets the stream up again left it deaf for
        # 5 min), then less and less often
        self.assertEqual(waits, [5, 10, 20, 40, 80, 160, 300, 300, 300])
        self.assertEqual(len(asked), 9)
        self.assertTrue(lis.no_audio_track)
        self.assertEqual(out.getvalue().count("has no audio track"), 1)  # said once, not every pass
        self.assertEqual(lis.last_audio, 0.0)  # the deaf alert keeps firing: nothing can be heard there
        metrics = Path(tempfile.mkdtemp()) / "sound.prom"
        old = ps.METRICS
        ps.METRICS = metrics
        try:
            ps.write_metrics([lis])
        finally:
            ps.METRICS = old
        self.assertIn('porchlight_sound_no_audio_track{camera="panel"} 1', metrics.read_text())

    def test_one_no_audio_track_answer_is_asked_again_in_seconds(self):
        lis = ps.Listener({"id": "panel", "record": {"stream": "panel_cam"}}, ps.Writer(Path(tempfile.mkdtemp())))
        answers = iter([False, True, True])
        lis.has_audio = lambda: next(answers)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            waits = self.run_cycles(lis, chunks_per_run=0, cycles=3)
        self.assertEqual(waits, [5, 5, 10])  # then the decoder's usual backoff, never 300 s
        self.assertFalse(lis.no_audio_track)
        self.assertNotIn("has no audio track", out.getvalue())

    def test_audio_coming_back_clears_it(self):
        lis = ps.Listener({"id": "panel", "record": {"stream": "panel_cam"}}, ps.Writer(Path(tempfile.mkdtemp())))
        lis.no_audio_track = True
        lis.has_audio = lambda: True
        with contextlib.redirect_stdout(io.StringIO()):
            waits = self.run_cycles(lis, chunks_per_run=2, cycles=1)
        self.assertFalse(lis.no_audio_track)
        self.assertEqual(waits, [5])

    def test_a_decoder_that_fails_for_another_reason_keeps_the_usual_backoff(self):
        for answer in (None, True):  # go2rtc down / camera offline, or a stream with audio that failed
            lis = ps.Listener({"id": "front_porch", "record": {"stream": "porch_cam"}}, ps.Writer(Path(tempfile.mkdtemp())))
            lis.has_audio = lambda answer=answer: answer
            with contextlib.redirect_stdout(io.StringIO()):
                waits = self.run_cycles(lis, chunks_per_run=0, cycles=3)
            self.assertEqual(waits, [5, 10, 20])
            self.assertFalse(lis.no_audio_track)

    def test_has_audio_reads_ffprobe(self):
        lis = ps.Listener({"id": "panel", "record": {"stream": "panel_cam"}}, ps.Writer(Path(tempfile.mkdtemp())))
        seen = []

        def fake(out, code=0, exc=None):
            def run(args, **kw):
                seen.append(args)
                if exc:
                    raise exc
                return ps.subprocess.CompletedProcess(args, code, out, "")
            return run

        old = ps.subprocess.run
        try:
            for run, want in ((fake("video\n"), False), (fake("video\naudio\n"), True), (fake("", 1), None),
                              (fake(""), None), (fake("", exc=FileNotFoundError("ffprobe")), None),
                              (fake("", exc=ps.subprocess.TimeoutExpired("ffprobe", 15)), None)):
                ps.subprocess.run = run
                self.assertIs(lis.has_audio(), want)
        finally:
            ps.subprocess.run = old
        self.assertEqual(seen[0][0], "ffprobe")
        self.assertEqual(seen[0][-1], ps.GO2RTC_RTSP + "panel_cam")  # go2rtc's restream, never the camera (rule 1)

    def test_audio_read_stamps_last_audio(self):
        lis = ps.Listener({"id": "front_porch", "record": {"stream": "porch_cam"}}, ps.Writer(Path(tempfile.mkdtemp())))
        before = ps.time.time()
        self.run_cycles(lis, chunks_per_run=2, cycles=1)
        self.assertGreaterEqual(lis.last_audio, before)

    def test_stall_watchdog_counts_from_the_spawn_until_audio_arrives(self):
        lis = ps.Listener({"id": "front_porch", "record": {"stream": "porch_cam"}}, ps.Writer(Path(tempfile.mkdtemp())))
        lis.proc, lis.spawned_at, lis.last_audio = object(), T, 0.0
        self.assertFalse(lis.stalled(T + 10))  # just started, no audio yet: give it STALL_S
        self.assertTrue(lis.stalled(T + ps.STALL_S + 1))
        lis.last_audio = T + 20
        self.assertFalse(lis.stalled(T + 40))
        self.assertTrue(lis.stalled(T + 20 + ps.STALL_S + 1))
        lis.proc = None
        self.assertFalse(lis.stalled(T + 999))

    def test_a_slow_snapshot_never_holds_up_the_audio_thread(self):
        """PY-9: the start snapshot (go2rtc's frame API, up to 10 s) ran on the audio thread; the pipe went unread, the
        clock check reset the detector and one alarm became two moments and two urgent pushes."""
        root = Path(tempfile.mkdtemp())
        w = ps.Writer(root)
        release, fetched = threading.Event(), []

        def slow(rec_id, start, stream, camera=None):
            release.wait(10)
            fetched.append(rec_id)

        w.snapshot = slow
        lis = ps.Listener({"id": "front_porch", "record": {"stream": "porch_cam"}}, w)
        base = {"id": "a1", "camera": "front_porch", "label": "smoke_alarm", "start": T, "score": 1.0, "box": [0, 0, 1, 1]}
        th = threading.Thread(target=lis.emit, args=({**base, "type": "start", "level": -20},))
        with contextlib.redirect_stdout(io.StringIO()):
            th.start()
            th.join(2)
        try:
            self.assertFalse(th.is_alive())  # returned while the frame was still on its way
            rec = json.loads((root / "events" / "2026-10-15.jsonl").read_text())
            self.assertEqual((rec["type"], rec["snapshot"]), ("start", "2026-10-15/a1.jpg"))
        finally:
            release.set()
        for t in threading.enumerate():
            if t.name == "snapshot-a1":
                t.join(5)
        self.assertEqual(fetched, ["a1"])

    def test_a_failing_disk_doesnt_end_the_thread(self):
        """PY-8: the end of an alarm written after the decoder dropped was outside run()'s try."""
        lis = ps.Listener({"id": "front_porch", "record": {"stream": "porch_cam"}}, ps.Writer(Path(tempfile.mkdtemp())))

        class Sounding(ps.sc.Detector):
            def close(self):
                return [{"type": "end", "id": "a1", "label": "smoke_alarm", "start": T, "end": T + 9}]

        lis.detector = Sounding("front_porch")
        ps.sc.Detector, real = Sounding, ps.sc.Detector

        def disk_full(rec):
            raise OSError(28, "No space left on device")

        lis.writer.event = disk_full
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                self.run_cycles(lis, chunks_per_run=0)
        finally:
            ps.sc.Detector = real
        self.assertEqual(lis.m["restarts"], 3)

    def test_ends_alarms_the_last_run_left_open(self):
        """CORE-1: a sound service killed mid-alarm leaves its start open; the next run ends it, so a later real alarm
        becomes its own moment (and gets its urgent push) instead of joining the old one."""
        root = Path(tempfile.mkdtemp())
        (root / "events").mkdir(parents=True)
        base = {"camera": "front_porch", "label": "smoke_alarm", "score": 1.0, "box": [0, 0, 1, 1], "zones": [],
                "current": [], "dwelled": [], "kind": "sound"}
        lines = [{**base, "type": "start", "id": "s1", "start": T - 300, "snapshot": "2026-10-15/s1.jpg"},
                 {**base, "type": "start", "id": "s2", "start": T - 200},
                 {**base, "type": "end", "id": "s2", "start": T - 200, "end": T - 150}]
        text = "".join(json.dumps(x) + "\n" for x in lines) + '{"type": "sta'  # the line the kill cut off, no newline
        (root / "events" / "2026-10-15.jsonl").write_text(text)
        w = ps.Writer(root)
        self.assertEqual(w.close_orphans(now=T), ["s1"])
        recs = [json.loads(x) for x in (root / "events" / "2026-10-15.jsonl").read_text().splitlines() if x.endswith("}")]
        e = recs[-1]
        self.assertEqual((e["type"], e["id"], e["end"], e["kind"], e["snapshot"], e["orphaned"]),
                         ("end", "s1", T - 300, "sound", "2026-10-15/s1.jpg", True))
        self.assertEqual(w.close_orphans(now=T), [])


class PrivacyTest(unittest.TestCase):
    """The alarm's picture is a frame from go2rtc: the camera's privacy areas are blacked out of it before it's kept."""

    def setUp(self):
        import cv2
        import numpy as np
        self.cv2, self.np = cv2, np
        self.root = Path(tempfile.mkdtemp())
        ok, jpg = cv2.imencode(".jpg", np.full((90, 160, 3), 255, np.uint8))
        self.jpg = jpg.tobytes()

        class Resp(io.BytesIO):
            def __enter__(s):
                return s

            def __exit__(s, *a):
                return False

        self.saved = (ps.urllib.request.urlopen, ps.ZONES)
        ps.urllib.request.urlopen = lambda url, timeout: Resp(self.jpg)
        ps.ZONES = self.root / "zones.json"

    def tearDown(self):
        ps.urllib.request.urlopen, ps.ZONES = self.saved

    def test_privacy_area_is_black_in_the_alarm_picture(self):
        ps.ZONES.write_text(json.dumps({"cameras": {"front_porch": [
            {"id": "window", "kind": "privacy", "points": [[0.5, 0], [1, 0], [1, 1], [0.5, 1]]},
            {"id": "clock", "kind": "mask", "points": [[0, 0], [0.2, 0], [0.2, 0.2]]}]}}))
        w = ps.Writer(self.root)
        self.assertEqual(w.snapshot("a1", T, "porch_cam", "front_porch"), "2026-10-15/a1.jpg")
        img = self.cv2.imread(str(self.root / "snapshots" / "2026-10-15" / "a1.jpg"))
        self.assertLess(int(img[:, 84:].max()), 40)
        self.assertGreater(int(img[:, :70].min()), 200)  # an ignore area isn't blacked out
        thumb = self.cv2.imread(str(self.root / "snapshots" / "2026-10-15" / "a1-thumb.jpg"))
        self.assertLess(int(thumb[:, thumb.shape[1] // 2 + 8:].max()), 40)

    def test_no_privacy_area_keeps_go2rtc_frame_as_it_came(self):
        w = ps.Writer(self.root)
        self.assertEqual(w.snapshot("a1", T, "porch_cam", "front_porch"), "2026-10-15/a1.jpg")  # no zones.json at all
        self.assertEqual((self.root / "snapshots" / "2026-10-15" / "a1.jpg").read_bytes(), self.jpg)

    def test_unreadable_zones_black_the_whole_picture(self):
        ps.ZONES.write_text('{"cameras": {"front_po')
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(ps.Writer(self.root).snapshot("a1", T, "porch_cam", "front_porch"), "2026-10-15/a1.jpg")
        img = self.cv2.imread(str(self.root / "snapshots" / "2026-10-15" / "a1.jpg"))
        self.assertLess(int(img.max()), 40)

class AlarmsOnlyTest(unittest.TestCase):
    """This service is smoke / CO only: glass and barks run in porchlight-heard, a unit of its own (PR 64 reviews)."""

    CAM = {"id": "front_porch", "record": {"stream": "porch_cam"}}

    def test_glass_only_cameras_get_no_alarm_listener_and_no_deaf_metric(self):
        """A camera with glass / barks but no smoke / CO never gets a decoder here, so it can't take this unit's tasks
        and never writes porchlight_sound_last_audio (PorchlightSoundDeaf, "smoke / CO detection is off")."""
        cfg = {"cameras": [{**self.CAM, "sound": True}, {"id": "kitchen", "live": {"full": "kitchen_panel"}, "sounds": {"labels": ["glass_break"]}}]}
        self.assertEqual([c["id"] for c in ps.alarm_cameras(cfg)], ["front_porch"])

    def test_glass_bark_settings_never_restart_this_service(self):
        base = {**self.CAM, "sound": True}
        cfgs = [{"cameras": [base]}, {"cameras": [{**base, "sounds": {"labels": ["dog_bark"]}}]},
                {"cameras": [base, {"id": "back_yard", "record": {"stream": "yard_cam_sub"}, "sounds": {"labels": ["glass_break"]}}]}]
        self.assertEqual(len({ps.sound_fingerprint(c) for c in cfgs}), 1)

    def test_this_service_never_loads_yamnet(self):
        import subprocess
        import sys
        out = subprocess.run([sys.executable, "-c", "import sys, porchlight_sound; print(sorted(m for m in ('openvino', 'sound_classes', 'multiprocessing') if m in sys.modules))"],
                             capture_output=True, text=True, check=True, cwd=str(Path(__file__).resolve().parent))
        self.assertEqual(out.stdout.strip(), "[]")

    def test_an_alarm_start_is_written_even_with_no_thread_to_spare(self):
        """TasksMax full: the snapshot thread can't start, but the smoke alarm's start record is written first."""
        root = Path(tempfile.mkdtemp())
        lis = ps.Listener({**self.CAM, "sound": True}, ps.Writer(root))
        old = threading.Thread.start
        threading.Thread.start = lambda self: (_ for _ in ()).throw(RuntimeError("can't start new thread"))
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                lis.emit({"type": "start", "id": "a1", "camera": "front_porch", "label": "smoke_alarm", "start": T, "score": 1.0, "box": [0, 0, 1, 1]})
        finally:
            threading.Thread.start = old
        lines = [json.loads(x) for x in (root / "events" / "2026-10-15.jsonl").read_text().splitlines()]
        self.assertEqual([(x["type"], x["label"]) for x in lines], [("start", "smoke_alarm")])


if __name__ == "__main__":
    unittest.main()
