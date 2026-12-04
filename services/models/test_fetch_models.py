"""Tests for fetch_models.py (run: python3 services/models/test_fetch_models.py)."""
import hashlib
import os
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import fetch_models as fm  # noqa: E402


def entry(name, data, for_="detect"):
    return {"name": name, "size": len(data), "sha256": hashlib.sha256(data).hexdigest(), "for": for_}


class FetchTest(unittest.TestCase):
    def setUp(self):
        self.src, self.dst = tempfile.mkdtemp(), tempfile.mkdtemp()
        self.files = {"a.xml": b"<xml/>", "a.bin": b"\x00" * 1000, "c.bin": b"clip"}
        for n, d in self.files.items():
            pathlib.Path(self.src, n).write_bytes(d)
        self.manifest = {"version": "t", "files": [entry("a.xml", self.files["a.xml"]), entry("a.bin", self.files["a.bin"]), entry("c.bin", self.files["c.bin"], "search")]}
        self.url = pathlib.Path(self.src).as_uri()

    def test_downloads_verifies_and_skips_what_is_there(self):
        self.assertEqual(fm.missing(self.dst, self.manifest), ["a.xml", "a.bin", "c.bin"])
        self.assertEqual(fm.fetch(self.dst, self.url, self.manifest, log=lambda *_: None), 3)
        self.assertEqual(fm.missing(self.dst, self.manifest), [])
        self.assertEqual(fm.fetch(self.dst, self.url, self.manifest, log=lambda *_: None), 0)

    def test_bad_checksum_is_never_used(self):
        pathlib.Path(self.src, "a.bin").write_bytes(b"\x01" * 1000)  # same size, different bytes
        with self.assertRaises(RuntimeError):
            fm.fetch(self.dst, self.url, self.manifest, log=lambda *_: None)
        self.assertFalse(os.path.exists(os.path.join(self.dst, "a.bin")))
        self.assertFalse(os.path.exists(os.path.join(self.dst, "a.bin.part")))

    def test_a_download_bigger_than_the_manifest_stops_and_leaves_nothing(self):  # REC-12
        class Endless:  # a wrong URL that keeps sending; a cut connection after that
            sent = 0

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self, n):
                self.sent += 1
                if self.sent > 3:
                    raise OSError("connection reset")
                return b"\x00" * 4096

        real = fm.OPENER.open
        fm.OPENER.open = lambda *a, **k: Endless()
        try:
            with self.assertRaises(RuntimeError):  # stopped at the manifest's 1000 bytes, not at the reset
                fm.fetch(self.dst, self.url, self.manifest, log=lambda *_: None)
            self.assertEqual(os.listdir(self.dst), [])
        finally:
            fm.OPENER.open = real

    def test_wait_returns_once_the_files_arrive(self):
        calls = []

        def sleep(_):
            calls.append(1)
            fm.fetch(self.dst, self.url, self.manifest, log=lambda *_: None)

        fm.wait_for(self.dst, self.manifest, "search", sleep=sleep, log=lambda *_: None)
        self.assertEqual(len(calls), 1)

    def test_missing_by_service(self):
        self.assertEqual(fm.missing(self.dst, self.manifest, "search"), ["c.bin"])

    def test_real_manifest_is_well_formed(self):
        import json
        m = json.load(open(os.path.join(os.path.dirname(__file__), "manifest.json")))
        self.assertEqual({e["for"] for e in m["files"]}, {"detect", "search", "sound"})
        for e in m["files"]:
            self.assertRegex(e["sha256"], r"^[0-9a-f]{64}$")
            # ArcFace (InsightFace buffalo_l) is non-commercial: never downloadable
            self.assertNotRegex(e["name"].lower(), r"arcface|insightface|buffalo|w600k")


if __name__ == "__main__":
    unittest.main()
