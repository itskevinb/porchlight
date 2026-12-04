"""Unit tests for upkeep.py (run: python3 deploy/recorder/test_upkeep.py)."""
import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from datetime import datetime, timezone

spec = importlib.util.spec_from_file_location("maint", os.path.join(os.path.dirname(__file__), "upkeep.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

T = datetime(2026, 10, 15, 12, 0, tzinfo=timezone.utc).timestamp()


def touch(base, t):
    d = datetime.fromtimestamp(t, timezone.utc)
    p = os.path.join(base, d.strftime("%Y-%m-%d"), d.strftime("%H"))
    os.makedirs(p, exist_ok=True)
    open(os.path.join(p, d.strftime("%M-%S") + ".ts"), "w").write("x")


def left(base):
    out = []
    for root, _, files in os.walk(base):
        for f in files:
            if not f.endswith(".ts"):
                continue
            day, hour = root.split(os.sep)[-2:]
            out.append(m.hour_start(day, hour) + int(f[:2]) * 60 + int(f[3:5]))
    return sorted(out)


class SpaceTest(unittest.TestCase):
    def test_deletes_oldest_hours_across_cameras_until_under_the_limit(self):
        with tempfile.TemporaryDirectory() as root:
            for cam, ages in (("a", [50, 10]), ("b", [40, 20, 0.2])):  # hours ago
                for h in ages:
                    touch(os.path.join(root, cam), T - h * 3600)
            used = {"v": 95.0}
            orig = m.shutil.rmtree

            def rmtree(p, ignore_errors=False):
                orig(p, ignore_errors=ignore_errors)
                used["v"] -= 3  # each hour frees 3%

            m.shutil.rmtree = rmtree
            try:
                n = m.prune_for_space(root, 90, T, used=lambda _: used["v"], rootfs=lambda _: False)
            finally:
                m.shutil.rmtree = orig
            self.assertEqual(n, 2)  # 95 → 92 → 89: the two oldest hours (a 50 h, b 40 h)
            self.assertEqual(len(left(os.path.join(root, "a"))), 1)
            self.assertEqual(len(left(os.path.join(root, "b"))), 2)

    def test_never_the_current_hour_and_off_means_off(self):
        with tempfile.TemporaryDirectory() as root:
            touch(os.path.join(root, "a"), T - 60)
            self.assertEqual(m.prune_for_space(root, 50, T, used=lambda _: 99.0, rootfs=lambda _: False), 0)
            self.assertEqual(m.prune_for_space(root, 0, T, used=lambda _: 99.0, rootfs=lambda _: False), 0)
            self.assertEqual(len(left(os.path.join(root, "a"))), 1)


    def fill(self, root, hours=120):
        for cam in ("a", "b"):
            for h in range(hours):  # 5 days of hours, newest 0.2 h ago
                touch(os.path.join(root, cam), T - (h + 0.2) * 3600)

    def test_a_disk_filled_by_something_else_never_empties_the_recordings(self):
        """REC-2: usage that deleting doesn't lower (the space goes elsewhere) used to delete every hour of every
        camera in one pass. Now a pass stops at what the overage needs and keeps each camera's last day."""
        with tempfile.TemporaryDirectory() as root:
            self.fill(root)
            gb = 1e9
            n = m.prune_for_space(root, 90, T, used=lambda _: 95.0, size=lambda _: 1000 * gb, rootfs=lambda _: False,
                                  sizeof=lambda _: 1 * gb)
            self.assertEqual(n, 50)  # 5% of 1000 GB, at 1 GB an hour
            n = m.prune_for_space(root, 90, T, used=lambda _: 95.0, size=lambda _: 1e6 * gb, rootfs=lambda _: False,
                                  sizeof=lambda _: 1 * gb)
            self.assertEqual(n, 240 - 50 - 2 * 24)  # needs more than there is: everything but the last day
            for cam in ("a", "b"):
                kept = left(os.path.join(root, cam))
                self.assertEqual(len(kept), 24)
                self.assertGreaterEqual(min(kept), T - 24 * 3600)

    def test_a_nearly_full_disk_may_take_the_last_day(self):
        with tempfile.TemporaryDirectory() as root:
            self.fill(root, hours=10)
            n = m.prune_for_space(root, 90, T, used=lambda _: 99.0, size=lambda _: 10 ** 15, rootfs=lambda _: False,
                                  sizeof=lambda _: 10 ** 9)
            self.assertEqual(n, 18)  # all but each camera's newest hour

    def test_refuses_when_the_recordings_disk_isnt_mounted(self):
        """mp0 missing: recordings land on the rootfs, which fills with other things. Nothing is deleted."""
        with tempfile.TemporaryDirectory() as root:
            self.fill(root, hours=48)
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                n = m.prune_for_space(root, 90, T, used=lambda _: 95.0, size=lambda _: 10 ** 12, rootfs=lambda _: True,
                                      sizeof=lambda _: 10 ** 6)
            self.assertEqual(n, 0)
            self.assertIn("is the recordings disk mounted", out.getvalue())
            self.assertEqual(len(left(os.path.join(root, "a"))), 48)
            # recordings that are most of the system disk: the limit works there as before
            n = m.prune_for_space(root, 90, T, used=lambda _: 95.0, size=lambda _: 100 * 10 ** 9, rootfs=lambda _: True,
                                  sizeof=lambda _: 10 ** 9)
            self.assertEqual(n, 5)


class WatchTest(unittest.TestCase):
    def test_keeps_footage_from_minutes_the_detector_was_not_watching(self):
        # 2026-10-17: the detector crash-looped for 37 min; "no events" must not read as "no activity"
        with tempfile.TemporaryDirectory() as root:
            base = os.path.join(root, "kitchen")
            for i in range(60):  # an hour of 10 s segments ending 20 min ago
                touch(base, T - 4800 + i * 60)
            watch = [T - 4800 + i * 60 for i in range(30)]  # watched the first half hour only
            n = m.prune_events_only(base, [], T, watched=m.watched_fn(watch))
            kept = left(base)
            self.assertEqual(n, 31)  # watched minutes with no activity go (minute 30 is within the 75 s slack)
            self.assertTrue(all(t >= T - 4800 + 31 * 60 for t in kept))
            self.assertEqual(len(kept), 29)  # the unwatched half hour stays

    def test_reads_the_watch_log(self):
        with tempfile.TemporaryDirectory() as d:
            day = datetime.fromtimestamp(T, timezone.utc).strftime("%Y-%m-%d")
            with open(os.path.join(d, f"{day}.jsonl"), "w") as f:
                f.write(json.dumps({"t": T - 60, "cameras": ["kitchen", "porch"]}) + "\n" + json.dumps({"t": T, "cameras": ["porch"]}) + "\nnot json\n")
            w = m.load_watch(d, T - 3600, T)
            self.assertEqual(w, {"kitchen": [T - 60], "porch": [T - 60, T]})
            self.assertTrue(m.watched_fn(w["kitchen"])(T - 30))
            self.assertFalse(m.watched_fn(w["kitchen"])(T + 120))


class OrphanTest(unittest.TestCase):
    def test_removed_camera_ages_out_then_its_folder_goes(self):
        with tempfile.TemporaryDirectory() as root:
            gone, kept = os.path.join(root, "garage"), os.path.join(root, "back_yard")
            touch(gone, T - 6 * 86400)
            touch(gone, T - 3600)
            touch(kept, T - 30 * 86400)
            open(os.path.join(gone, "live.m3u8"), "w").write("x")
            m.prune_orphans(root, {"back_yard"}, T)
            self.assertEqual(left(gone), [T - 3600])  # the recent hour stays (5 days)
            self.assertEqual(len(left(kept)), 1)  # recorded cameras are not touched here
            m.prune_orphans(root, {"back_yard"}, T + 6 * 86400)
            self.assertFalse(os.path.exists(gone))
            self.assertTrue(os.path.exists(kept))


class EventsOnlyTest(unittest.TestCase):
    def test_keeps_activity_and_the_recent_buffer(self):
        base = tempfile.mkdtemp()
        for t in range(int(T - 3600), int(T), 10):  # an hour of 10 s segments
            touch(base, t)
        windows = m.keep_windows([(T - 3000, T - 2950), (T - 2930, T - 2920)])  # two tracks 20 s apart: one window
        self.assertEqual(windows, [(T - 3010, T - 2910)])
        m.prune_events_only(base, windows, T)
        kept = left(base)
        old = [t for t in kept if t <= T - 600]
        self.assertTrue(all(T - 3020 <= t <= T - 2910 for t in old))  # only the activity (and its pad)
        self.assertEqual(len([t for t in kept if t > T - 600]), 59)  # the last 10 min untouched
        self.assertGreaterEqual(len(old), 10)

    def test_load_tracks_open_and_stale(self):
        d = tempfile.mkdtemp()
        with open(os.path.join(d, "2026-10-15.jsonl"), "w") as f:
            f.write(json.dumps({"type": "start", "id": "a", "camera": "kitchen", "start": T - 100}) + "\n")
            f.write(json.dumps({"type": "start", "id": "b", "camera": "kitchen", "start": T - 9000}) + "\n")
            f.write(json.dumps({"type": "start", "id": "c", "camera": "kitchen", "start": T - 500}) + "\n")
            f.write(json.dumps({"type": "end", "id": "c", "camera": "kitchen", "start": T - 500, "end": T - 450}) + "\n")
            f.write("not json\n")
        tr = m.load_tracks(d, T - 86400, T)
        self.assertEqual(sorted(tr["kitchen"]), [(T - 9000, T - 9000 + 7200), (T - 500, T - 450), (T - 100, T)])


class MainWatchdogTest(unittest.TestCase):
    """A stale recorder that has run a minute is restarted; a healthy one that has run a minute is settled (its
    restart backoff starts over); one still in its first minute (or crash-looping) is left to systemd's backoff."""

    def run_pass(self, segment_age, up):
        d = tempfile.mkdtemp()
        rec = os.path.join(d, "rec")
        now = datetime.now(timezone.utc).timestamp()
        touch(os.path.join(rec, "porch"), now)
        for root, _, files in os.walk(rec):
            for f in files:
                os.utime(os.path.join(root, f), (now - segment_age, now - segment_age))
        cfg = os.path.join(d, "porchlight.json")
        json.dump({"recordingsDir": rec, "cameras": [{"id": "porch", "record": {"stream": "porch", "days": 5}}]}, open(cfg, "w"))
        json.dump({"storage": {"maxUsePercent": None}}, open(os.path.join(d, "site.json"), "w"))
        saved = (m.CONFIG, m.OUT, m.RESTARTS, m.SITE, m.STORAGE_STATE)
        m.CONFIG, m.OUT, m.RESTARTS = cfg, os.path.join(d, "out.prom"), os.path.join(d, "restarts.json")
        m.SITE, m.STORAGE_STATE = os.path.join(d, "site.json"), os.path.join(d, "storage.json")
        calls = []
        try:
            m.main(restart=lambda cid: calls.append(("restart", cid)), uptime=lambda cid: up,
                   settle=lambda cid: calls.append(("settle", cid)))
        finally:
            m.CONFIG, m.OUT, m.RESTARTS, m.SITE, m.STORAGE_STATE = saved
        return calls

    def test_stale_and_up_a_minute_restarts(self):
        self.assertEqual(self.run_pass(segment_age=600, up=120), [("restart", "porch")])

    def test_healthy_and_up_a_minute_settles(self):
        self.assertEqual(self.run_pass(segment_age=5, up=120), [("settle", "porch")])

    def test_first_minute_left_alone(self):
        self.assertEqual(self.run_pass(segment_age=600, up=10), [])
        self.assertEqual(self.run_pass(segment_age=5, up=10), [])


class SystemdBackoffTest(unittest.TestCase):
    """REC-1: a recorder waiting out its RestartSteps backoff still has its last start in ActiveEnterTimestampMonotonic.
    Upkeep must not read that as "up a minute": restarting or reset-failing it zeroes NRestarts and the backoff."""

    def fake_systemctl(self, active, sub, since_s, n_restarts):
        calls = []

        class Done:
            def __init__(self, out=""):
                self.stdout = out

        def run(cmd, **kw):
            if cmd[:2] == ["systemctl", "show"]:
                mono = int((m.time.monotonic() - since_s) * 1e6)
                if "--value" in cmd:  # the one-property form: answer that property only
                    prop = cmd[cmd.index("-p") + 1]
                    return Done({"ActiveEnterTimestampMonotonic": str(mono), "NRestarts": str(n_restarts)}.get(prop, "") + "\n")
                return Done(f"ActiveState={active}\nSubState={sub}\nActiveEnterTimestampMonotonic={mono}\nNRestarts={n_restarts}\n")
            calls.append(cmd[1])
            return Done()

        return run, calls

    def pass_with(self, segment_age, **state):
        run, calls = self.fake_systemctl(**state)
        saved = m.subprocess.run
        m.subprocess.run = run
        try:
            d = tempfile.mkdtemp()
            rec = os.path.join(d, "rec")
            now = datetime.now(timezone.utc).timestamp()
            touch(os.path.join(rec, "porch"), now)
            for root, _, files in os.walk(rec):
                for f in files:
                    os.utime(os.path.join(root, f), (now - segment_age, now - segment_age))
            cfg = os.path.join(d, "porchlight.json")
            json.dump({"recordingsDir": rec, "cameras": [{"id": "porch", "record": {"stream": "porch", "days": 5}}]}, open(cfg, "w"))
            json.dump({"storage": {"maxUsePercent": None}}, open(os.path.join(d, "site.json"), "w"))
            keep = (m.CONFIG, m.OUT, m.RESTARTS, m.SITE, m.STORAGE_STATE)
            m.CONFIG, m.OUT, m.RESTARTS = cfg, os.path.join(d, "out.prom"), os.path.join(d, "restarts.json")
            m.SITE, m.STORAGE_STATE = os.path.join(d, "site.json"), os.path.join(d, "storage.json")
            try:
                m.main()  # the real systemd_uptime / systemd_restart / systemd_settle, over a fake systemctl
            finally:
                m.CONFIG, m.OUT, m.RESTARTS, m.SITE, m.STORAGE_STATE = keep
        finally:
            m.subprocess.run = saved
        return calls

    def test_stale_recorder_waiting_in_backoff_is_not_restarted(self):
        # step 5 of the ladder: last start 150 s ago, now waiting in auto-restart
        self.assertEqual(self.pass_with(600, active="activating", sub="auto-restart", since_s=150, n_restarts=5), [])

    def test_stale_recorder_failed_or_starting_is_not_restarted(self):
        self.assertEqual(self.pass_with(600, active="failed", sub="failed", since_s=400, n_restarts=6), [])
        self.assertEqual(self.pass_with(600, active="activating", sub="start", since_s=400, n_restarts=2), [])

    def test_stale_recorder_running_a_minute_is_restarted(self):
        self.assertEqual(self.pass_with(600, active="active", sub="running", since_s=120, n_restarts=3), ["restart"])

    def test_settle_resets_only_a_recorder_running_a_minute(self):
        self.assertEqual(self.pass_with(5, active="active", sub="running", since_s=120, n_restarts=3), ["reset-failed"])
        self.assertEqual(self.pass_with(5, active="active", sub="running", since_s=120, n_restarts=0), [])
        self.assertEqual(self.pass_with(5, active="active", sub="running", since_s=20, n_restarts=3), [])

    def test_settle_never_resets_a_unit_mid_backoff(self):
        run, calls = self.fake_systemctl(active="activating", sub="auto-restart", since_s=150, n_restarts=4)
        saved = m.subprocess.run
        m.subprocess.run = run
        try:
            m.systemd_settle("porch")
        finally:
            m.subprocess.run = saved
        self.assertEqual(calls, [])


class PauseTest(unittest.TestCase):
    def write(self, d, obj):
        p = os.path.join(d, "pause.json")
        json.dump(obj, open(p, "w"))
        return p

    def test_spans_from_history_and_open_pause_up_to_the_heartbeat(self):
        with tempfile.TemporaryDirectory() as d:
            p = self.write(d, {"at": T - 60, "paused": {"music_room": T - 600},
                               "history": [{"camera": "music_room", "from": T - 7200, "to": T - 3600}]})
            self.assertEqual(m.load_pause(p, T), {"music_room": [(T - 7200, T - 3600), (T - 600, T)]})

    def test_a_dead_app_ends_the_open_pause_at_its_heartbeat(self):
        with tempfile.TemporaryDirectory() as d:
            p = self.write(d, {"at": T - 3600, "paused": {"music_room": T - 7200}, "history": []})
            self.assertEqual(m.load_pause(p, T), {"music_room": [(T - 7200, T - 3600 + m.PAUSE_STALE_S)]})

    def test_an_alerts_only_pause_keeps_the_footage(self):
        """The indoor rule's pauseWhat "alerts": the app lists such cameras under "quiet", never "paused" or "history"."""
        with tempfile.TemporaryDirectory() as d:
            p = self.write(d, {"at": T - 60, "paused": {}, "history": [], "quiet": {"kitchen": T - 600}})
            self.assertEqual(m.load_pause(p, T), {})

    def test_missing_or_bad_file_pauses_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(m.load_pause(os.path.join(d, "none.json"), T), {})
            open(os.path.join(d, "bad.json"), "w").write("{half")
            self.assertEqual(m.load_pause(os.path.join(d, "bad.json"), T), {})

    def test_deletes_only_closed_segments_wholly_inside_a_pause(self):
        with tempfile.TemporaryDirectory() as base:
            for t in range(int(T - 300), int(T), 10):
                touch(base, t)
            n = m.prune_paused(base, [(T - 200, T)], T)
            # kept: before the pause (T-300..T-210) and the last ones the recorder may still write (settle 30 s)
            self.assertEqual(left(base), [T - 300 + i * 10 for i in range(10)] + [T - 30, T - 20, T - 10])
            self.assertEqual(n, 17)

    def test_segment_straddling_the_pause_start_is_kept(self):
        with tempfile.TemporaryDirectory() as base:
            touch(base, T - 205)
            m.prune_paused(base, [(T - 200, T)], T)
            self.assertEqual(left(base), [T - 205])

    def test_a_segment_runs_to_the_next_ones_start(self):  # REC-7: 12 s segments (a keyframe after 10 s)
        with tempfile.TemporaryDirectory() as base:
            for t in range(int(T - 207), int(T - 60), 12):
                touch(base, t)
            m.prune_paused(base, [(T - 200, T - 100)], T)
            # T-111 really runs to T-99, past the resume at T-100: kept (taking 10 s deleted it)
            self.assertEqual(left(base), [T - 207, T - 111, T - 99, T - 87, T - 75, T - 63])

    def test_no_spans_or_no_folder_is_a_no_op(self):
        with tempfile.TemporaryDirectory() as base:
            touch(base, T - 100)
            self.assertEqual(m.prune_paused(base, None, T), 0)
            self.assertEqual(m.prune_paused(os.path.join(base, "nope"), [(T - 200, T)], T), 0)
            self.assertEqual(left(base), [T - 100])



class WriteSafeTest(unittest.TestCase):
    def test_never_writes_through_a_link_planted_at_the_file_or_its_tmp(self):
        # root writes storage.json, recorder-restarts.json and the textfile into folders the app user can write (DEPLOY-1)
        with tempfile.TemporaryDirectory() as d:
            victim = os.path.join(d, "victim")
            open(victim, "w").write("keep")
            os.chmod(victim, 0o600)
            target = os.path.join(d, "storage.json")
            os.symlink(victim, target + ".tmp")
            m.write_safe(target, "{}")
            self.assertEqual(open(target).read(), "{}")
            os.unlink(target)
            os.symlink(victim, target)
            m.write_safe(target, "[]")
            self.assertFalse(os.path.islink(target))
            self.assertEqual(open(victim).read(), "keep")
            self.assertEqual(os.stat(victim).st_mode & 0o777, 0o600)
            self.assertEqual(os.stat(target).st_mode & 0o777, 0o644)

if __name__ == "__main__":
    unittest.main()
