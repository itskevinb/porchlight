"""Unit tests for porchlight_recorder.py (run: python3 services/recorder/test_recorder.py)."""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import porchlight_recorder as r  # noqa: E402


class FakeProc:
    def __init__(self, cmd):
        self.cmd, self.returncode, self.terminated = cmd, None, False

    def poll(self):
        return self.returncode

    def terminate(self):
        self.terminated, self.returncode = True, -15

    def wait(self, timeout=None):
        return self.returncode

    def kill(self):
        self.returncode = -9


class SupervisorTest(unittest.TestCase):
    def setUp(self):
        self.t = 0.0
        self.spawned = []
        self.root = tempfile.mkdtemp()

        def spawn(cmd):
            p = FakeProc(cmd)
            self.spawned.append(p)
            return p

        self.sup = r.Supervisor(spawn=spawn, clock=lambda: self.t, log=lambda *_: None)

    def cfg(self, cams):
        return {"recordingsDir": self.root, "cameras": cams}

    def test_one_ffmpeg_per_recorded_camera(self):
        self.sup.sync(r.wanted(self.cfg([
            {"id": "yard", "record": {"stream": "yard_sub"}}, {"id": "door"}, {"id": "porch", "record": {"stream": "porch"}}])))
        self.assertEqual(len(self.spawned), 2)
        self.assertIn(r.GO2RTC_RTSP + "yard_sub", self.spawned[0].cmd)
        self.assertTrue(os.path.isdir(os.path.join(self.root, "yard")))
        self.sup.tick()
        self.assertEqual(len(self.spawned), 2)  # still running: nothing new

    def test_backoff_doubles_on_quick_deaths_and_resets_after_a_good_run(self):
        self.sup.sync(r.wanted(self.cfg([{"id": "yard", "record": {"stream": "s"}}])))
        self.spawned[-1].returncode = 1
        self.t = 1
        self.sup.tick()  # died after 1 s: wait 10 s
        self.assertEqual(len(self.spawned), 1)
        self.t = 10.5
        self.sup.tick()
        self.assertEqual(len(self.spawned), 1)
        self.t = 11
        self.sup.tick()
        self.assertEqual(len(self.spawned), 2)
        self.t = 200
        self.spawned[-1].returncode = 1
        self.sup.tick()  # ran 189 s: back to 5 s
        self.t = 205
        self.sup.tick()
        self.assertEqual(len(self.spawned), 3)

    def test_settings_change_restarts_only_that_camera_and_removal_stops_it(self):
        self.sup.sync(r.wanted(self.cfg([{"id": "a", "record": {"stream": "a"}}, {"id": "b", "record": {"stream": "b"}}])))
        a, b = self.spawned
        self.sup.sync(r.wanted(self.cfg([{"id": "a", "record": {"stream": "a_sub"}}, {"id": "b", "record": {"stream": "b"}}])))
        self.assertTrue(a.terminated)
        self.assertFalse(b.terminated)
        self.assertEqual(len(self.spawned), 3)
        self.sup.sync(r.wanted(self.cfg([{"id": "a", "record": {"stream": "a_sub"}}])))
        self.assertTrue(b.terminated)
        self.assertEqual(list(self.sup.children), ["a"])

    def test_watchdog_restart_and_uptime(self):
        self.sup.sync(r.wanted(self.cfg([{"id": "a", "record": {"stream": "a"}}])))
        self.t = 90
        self.assertEqual(self.sup.uptime("a"), 90)
        self.sup.restart("a")
        self.assertTrue(self.spawned[0].terminated)
        self.assertEqual(len(self.spawned), 2)
        self.assertEqual(self.sup.uptime("a"), 0)
        self.assertEqual(self.sup.uptime("nope"), 0)


if __name__ == "__main__":
    unittest.main()
