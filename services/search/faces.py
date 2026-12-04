"""Face recognition for cameras with `"faces": true`: who is this person? Runs in the house (CPU), like visual search.

For every finished person track on such a camera, a few full-resolution frames come from the recording (the detector
only sees a scaled-down picture): just after the person appears and just before they leave, where the track's start
and end boxes say where they are, plus a few from the middle of longer visits (kept only when there is exactly one
face in view, since the box in between is unknown). YuNet finds the faces, and the clear frontal ones become vectors:
ArcFace R50 on the iGPU when its model file is there (an optional file placed by hand, non-commercial licence, never
shipped or downloaded), else SFace on the CPU. Faces and their aligned 112x112 close-ups are kept per
UTC day (KEEP_DAYS, like the search vectors); switching models re-measures every kept close-up.

People are named in the app: an admin picks faces and says who they are ("Not a person" for a decoration's face).
Those faces become the person's examples (kept until removed). A track is matched to the person whose examples are
closest, if close enough (MATCH) and clearly closer than anyone else (MARGIN). Matching is redone whenever the
examples change, so naming a face also names that person's earlier visits.

Models (opencv_zoo): face_detection_yunet_2023mar.onnx (MIT), face_recognition_sface_2021dec.onnx (Apache-2.0; also
does the alignment for ArcFace, which uses the same 5-point template). Optional: face_arcface_r50.xml/.bin.
"""
from __future__ import annotations

import json
import os
import re
import secrets
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

# Cosine needed to call a face someone, per model. SFace's own threshold is 0.363 on clean photos; ArcFace on the porch
# (2026-10-17, 8 faces): same person across visits 0.37, different people up to ~0.17. Re-measure as more get named.
MATCH = {"sface": 0.42, "arcface-r50": 0.30}
MARGIN = 0.05
MIN_WIDTH = 36  # pixels at full resolution: smaller faces don't identify anyone reliably (measured on the porch)
MIN_SCORE = 0.85
STARTS = (0.3, 1.0, 2.0, 3.0)  # seconds after a track appears (people arriving face the camera)
ENDS = (3.0, 1.5, 0.3)  # seconds before it ends
MIDDLE_EVERY_S = 2.0  # longer visits: a frame every 2 s in between (someone waiting at the door), at most MIDDLE_MAX
MIDDLE_MAX = 6
PER_TRACK = 4  # best faces kept per track
DUPLICATE = 0.97  # cosine above which two faces of one track count as the same picture
SETTLE_S = 30  # a track's last segment must be on disk
ID = re.compile(r"^[A-Za-z0-9._-]{1,80}$")


def utc_day(t: float) -> str:
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%d")


def unit(v: np.ndarray) -> np.ndarray:
    v = np.asarray(v, np.float32)
    n = np.linalg.norm(v, axis=-1, keepdims=True)
    return v / np.where(n == 0, 1, n)


def grow(box, by: float):
    """A normalised [x1, y1, x2, y2] box grown by `by` of its size on each side, clipped to the frame."""
    x1, y1, x2, y2 = box
    w, h = x2 - x1, y2 - y1
    return [max(0.0, x1 - by * w), max(0.0, y1 - by * h), min(1.0, x2 + by * w), min(1.0, y2 + by * h)]


def frontal(face) -> bool:
    """YuNet row: x, y, w, h, then right eye, left eye, nose, mouth corners (x, y each), score. The nose between the
    eyes means the face is turned at most ~45 degrees: a profile doesn't identify anyone at these sizes."""
    rx, lx, nx = face[4], face[6], face[8]
    lo, hi = min(rx, lx), max(rx, lx)
    eyes = hi - lo
    return eyes > 0.2 * face[2] and lo + 0.1 * eyes <= nx <= hi - 0.1 * eyes


def times(start: float, end: float) -> list[tuple[float, str]]:
    """(time, which box) pairs to look at for a track: the start box near its start, the end box near its end, and
    "both" (the two boxes together) in the middle of a long visit."""
    out = [(start + s, "start") for s in STARTS if start + s < end]
    out += [(end - s, "end") for s in ENDS if end - s > start + STARTS[-1]]
    lo, hi = start + STARTS[-1] + MIDDLE_EVERY_S, end - ENDS[0] - MIDDLE_EVERY_S / 2
    if hi > lo:
        n = min(MIDDLE_MAX, int((hi - lo) / MIDDLE_EVERY_S) + 1)
        out += [(lo + i * (hi - lo) / max(1, n - 1), "both") for i in range(n)] if n > 1 else [(lo, "both")]
    return sorted(out)


def union(a, b):
    return [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]


def closest(faces: np.ndarray, examples: np.ndarray, owners: list[str]) -> list[tuple[str | None, float, float]]:
    """For each face: the closest person, their score, and how far ahead of the next person they are (the margin;
    1.0 when only one person is named)."""
    if not len(faces) or not len(examples):
        return [(None, 0.0, 0.0)] * len(faces)
    sims = unit(faces) @ unit(examples).T  # [faces, examples]
    people = sorted(set(owners))
    cols = {p: [i for i, o in enumerate(owners) if o == p] for p in people}
    best = np.stack([sims[:, cols[p]].max(axis=1) for p in people], axis=1)  # [faces, people]
    out = []
    for row in best:
        order = np.argsort(-row)
        top = float(row[order[0]])
        second = float(row[order[1]]) if len(order) > 1 else top - 1.0
        out.append((people[order[0]], top, top - second))
    return out


def match(faces: np.ndarray, examples: np.ndarray, owners: list[str], threshold: float = MATCH["sface"]) -> list[tuple[str | None, float]]:
    """For each face: (person id, score) of the closest person, or (None, best score) if no one is close enough or two
    people are about as close."""
    return [(p, s) if p and s >= threshold and m >= MARGIN else (None, s) for p, s, m in closest(faces, examples, owners)]


def track_match(results: list[tuple[str | None, float]], margins: list[float] | None = None) -> tuple[str | None, float] | tuple[str | None, float, float]:
    """A track is the person most of its matched faces agree on (ties: the best score). With `margins` (one per
    result), also the margin of that person's best face (alerts only trust a clear lead, familiar.ts)."""
    votes: dict[str, list[tuple[float, float]]] = {}
    for i, (p, s) in enumerate(results):
        if p:
            votes.setdefault(p, []).append((s, margins[i] if margins else 0.0))
    if not votes:
        return (None, 0.0) if margins is None else (None, 0.0, 0.0)
    p = max(votes, key=lambda k: (len(votes[k]), max(v[0] for v in votes[k])))
    s, m = max(votes[p])
    return (p, s) if margins is None else (p, s, m)


def set_aside(f: Path, e: Exception):
    """Move an unreadable state file to <name>.bad (kept for a look, never read again) instead of failing to start."""
    print(f"{f.name} unreadable ({type(e).__name__}: {e}): moved aside to {f.name}.bad", flush=True)
    try:
        os.replace(f, f.with_name(f.name + ".bad"))
    except OSError as e2:
        print(f"{f.name}: {e2}", flush=True)


class Faces:
    """Indexed faces per day + named people. Thread-safe (the indexer writes, the HTTP handlers read and name)."""

    def __init__(self, root: Path, model: str = "sface", embed=None):
        """model: which face model the vectors come from; embed(list of 112x112 BGR close-ups) -> [n, dim] vectors, used
        to re-measure every kept face and named example when the model changed since last time."""
        self.root = root / "faces"
        self.model = model
        self.threshold = MATCH.get(model, 0.4)
        (self.root / "crops").mkdir(parents=True, exist_ok=True)
        (self.root / "examples").mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.days: dict[str, dict] = {}
        self.done: dict[str, set] = {}  # tracks looked at, with or without faces
        for f in self.root.glob("*.tmp*"):
            f.unlink(missing_ok=True)
        # an unreadable file (cut short by a power cut) is moved aside instead of crash-looping the service (REC-4)
        for f in sorted(self.root.glob("*.npz")):
            try:
                z = np.load(f, allow_pickle=False)
                self.days[f.stem] = {k: (list(z[k]) if z[k].dtype.kind in "US" else z[k]) for k in z.files}
            except Exception as e:  # noqa: BLE001
                set_aside(f, e)
        for f in sorted(self.root.glob("*.done.json")):
            day = f.name.split(".")[0]
            try:
                self.done[day] = set(json.loads(f.read_text()))
            except (OSError, ValueError, TypeError) as e:
                set_aside(f, e)  # the tracks with faces kept stay done; the others are looked at again
                self.done[day] = set(self.days.get(day, {}).get("tracks", []))
        self.people = self._load_people()
        self.matches: dict[str, dict] = {}
        try:
            was = json.loads((self.root / "model.json").read_text())["model"]
        except (OSError, ValueError, KeyError):
            was = "sface"  # faces kept before models were recorded
        if was != model and embed is not None:
            self._remeasure(embed)
        (self.root / "model.json").write_text(json.dumps({"model": model}))
        self.rematch()

    def _remeasure(self, embed):
        """New model: every kept close-up and named example gets a new vector (close-ups that are gone are dropped)."""
        import cv2
        for day, d in self.days.items():
            read = [cv2.imread(str(self.root / "crops" / day / f"{fid}.jpg")) for fid in d["ids"]]
            keep = [i for i, img in enumerate(read) if img is not None]  # gone or unreadable: dropped (REC-4)
            imgs = [read[i] for i in keep]
            for k in ("ids", "tracks", "cams"):
                d[k] = [d[k][i] for i in keep]
            for k in ("w", "ts"):
                d[k] = d[k][keep]
            d["vec"] = (np.asarray(embed(imgs)) if imgs else np.zeros((0, 1))).astype(np.float16)
            self._save_day(day)
        for p in self.people:
            ex = [e for e in p["examples"] if (self.root / "examples" / f"{e['id']}.jpg").exists()]
            vecs = embed([cv2.imread(str(self.root / "examples" / f"{e['id']}.jpg")) for e in ex]) if ex else []
            for e, v in zip(ex, vecs):
                e["vec"] = [round(float(x), 5) for x in v]
            p["examples"] = ex
        self.people = [p for p in self.people if p["examples"]]
        self._save_people()
        print(f"faces: re-measured {self.count()} faces and {sum(len(p['examples']) for p in self.people)} named examples with {self.model}", flush=True)

    def _save_day(self, day: str):
        d = self.days[day]
        tmp = self.root / f"{day}.{os.getpid()}.tmp.npz"
        np.savez(tmp, vec=d["vec"], ids=np.array(d["ids"]), tracks=np.array(d["tracks"]), cams=np.array(d["cams"]), ts=d["ts"], w=d["w"])
        os.replace(tmp, self.root / f"{day}.npz")

    # --- people -------------------------------------------------------------------------------------------------
    def _load_people(self) -> list[dict]:
        try:
            return json.loads((self.root / "people.json").read_text())["people"]
        except (OSError, ValueError, KeyError):
            return []

    def _save_people(self):
        tmp = self.root / f"people.{os.getpid()}.tmp"
        tmp.write_text(json.dumps({"people": self.people}))
        os.replace(tmp, self.root / "people.json")

    def _face(self, face_id: str) -> tuple[str, dict, int] | None:
        for day, d in self.days.items():
            for i, fid in enumerate(d["ids"]):
                if fid == face_id:
                    return day, d, i
        return None

    def list_people(self) -> list[dict]:
        with self.lock:
            return [{"id": p["id"], "name": p["name"], "ignore": p.get("ignore", False),
                     "faces": [e["id"] for e in p["examples"]]} for p in self.people]

    def add_examples(self, person_id: str | None, face_ids: list[str], name: str | None = None, ignore: bool = False) -> dict:
        """Name faces: as an existing person (person_id) or a new one (name). Each face moves to that person (a face
        has one owner). Returns the person."""
        with self.lock:
            # every id is checked and looked up before anything changes: a failing one (pruned meanwhile) used to
            # leave an empty new person and the faces before it already moved (REC-9)
            picked = []
            for fid in face_ids:
                if not ID.fullmatch(fid):
                    raise ValueError("bad face id")
                known = next((e for p in self.people for e in p["examples"] if e["id"] == fid), None)
                src = None
                if known is None:  # a new example: from the indexed faces (its close-up is kept with it)
                    hit = self._face(fid)
                    if hit is None:
                        raise KeyError(f"no such face {fid}")
                    day, d, i = hit
                    known = {"id": fid, "vec": [round(float(x), 5) for x in d["vec"][i]], "camera": str(d["cams"][i]), "at": float(d["ts"][i])}
                    src = self.root / "crops" / day / f"{fid}.jpg"
                picked.append((fid, known, src))
            if person_id:
                person = next((p for p in self.people if p["id"] == person_id), None)
                if person is None:
                    raise KeyError("no such person")
            else:
                name = (name or "").strip()[:40]
                if not name:
                    raise ValueError("name required")
                person = {"id": secrets.token_hex(4), "name": name, "ignore": ignore, "examples": []}
                self.people.append(person)
            for fid, known, src in picked:
                if src is not None and src.exists():
                    (self.root / "examples" / f"{fid}.jpg").write_bytes(src.read_bytes())
                for p in self.people:  # a face belongs to one person
                    p["examples"] = [e for e in p["examples"] if e["id"] != fid]
                person["examples"].append(known)
            self.people = [p for p in self.people if p["examples"] or p is person]
            self._save_people()
        self.rematch()
        return {"id": person["id"], "name": person["name"]}

    def remove_examples(self, face_ids: list[str]):
        if not all(ID.fullmatch(f) for f in face_ids):  # they name files (REC-11)
            raise ValueError("bad face id")
        with self.lock:
            for p in self.people:
                p["examples"] = [e for e in p["examples"] if e["id"] not in face_ids]
            self._save_people()
            for fid in face_ids:
                (self.root / "examples" / f"{fid}.jpg").unlink(missing_ok=True)
        self.rematch()

    def update_person(self, person_id: str, name: str | None = None, delete: bool = False):
        with self.lock:
            person = next((p for p in self.people if p["id"] == person_id), None)
            if person is None:
                raise KeyError("no such person")
            if delete:
                self.people.remove(person)
                for e in person["examples"]:
                    (self.root / "examples" / f"{e['id']}.jpg").unlink(missing_ok=True)
            elif name and name.strip():
                person["name"] = name.strip()[:40]
            self._save_people()
        self.rematch()

    # --- indexed faces ------------------------------------------------------------------------------------------
    def is_done(self, day: str, track: str) -> bool:
        with self.lock:
            return track in self.done.get(day, set())

    def add(self, day: str, track: str, camera: str, faces: list[dict]):
        """Faces of one track: dicts with id, vec, t, w, score, jpg (bytes of the 112x112 close-up)."""
        with self.lock:
            if faces:
                (self.root / "crops" / day).mkdir(exist_ok=True)
                for f in faces:
                    (self.root / "crops" / day / f"{f['id']}.jpg").write_bytes(f["jpg"])
                dim = len(faces[0]["vec"])
                d = self.days.setdefault(day, {"vec": np.zeros((0, dim), np.float16), "ids": [], "tracks": [], "cams": [],
                                               "ts": np.zeros(0), "w": np.zeros(0, np.float32)})
                d["vec"] = np.concatenate([d["vec"], np.stack([f["vec"] for f in faces]).astype(np.float16)])
                d["ids"] += [f["id"] for f in faces]
                d["tracks"] += [track] * len(faces)
                d["cams"] += [camera] * len(faces)
                d["ts"] = np.concatenate([d["ts"], [f["t"] for f in faces]])
                d["w"] = np.concatenate([d["w"], np.asarray([f["w"] for f in faces], np.float32)])
                self._save_day(day)
            self.done.setdefault(day, set()).add(track)
            tmp = self.root / f"{day}.{os.getpid()}.tmp.json"
            tmp.write_text(json.dumps(sorted(self.done[day])))
            os.replace(tmp, self.root / f"{day}.done.json")
        if faces:
            self.rematch(day)

    def delete(self, face_ids: list[str]):
        """Forget faces for good (a stranger, a bad picture): their vectors and close-ups go, named examples too. Their
        tracks stay looked-at, so they don't come back."""
        if not all(ID.fullmatch(f) for f in face_ids):  # they name files (REC-11)
            raise ValueError("bad face id")
        gone = set(face_ids)
        with self.lock:
            for p in self.people:
                p["examples"] = [e for e in p["examples"] if e["id"] not in gone]
            self.people = [p for p in self.people if p["examples"]]
            self._save_people()
            for day, d in self.days.items():
                keep = [i for i, fid in enumerate(d["ids"]) if fid not in gone]
                if len(keep) == len(d["ids"]):
                    continue
                for fid in set(d["ids"]) & gone:
                    (self.root / "crops" / day / f"{fid}.jpg").unlink(missing_ok=True)
                for k in ("ids", "tracks", "cams"):
                    d[k] = [d[k][i] for i in keep]
                for k in ("vec", "ts", "w"):
                    d[k] = d[k][keep]
                self._save_day(day)
            for fid in gone:
                (self.root / "examples" / f"{fid}.jpg").unlink(missing_ok=True)
        self.rematch()

    def prune(self, keep_from: str):
        with self.lock:
            for day in [d for d in set(self.days) | set(self.done) if d < keep_from]:
                self.days.pop(day, None)
                self.done.pop(day, None)
                for f in (self.root / f"{day}.npz", self.root / f"{day}.done.json"):
                    f.unlink(missing_ok=True)
                crops = self.root / "crops" / day
                if crops.is_dir():
                    for f in crops.iterdir():
                        f.unlink(missing_ok=True)
                    crops.rmdir()
                for k in [k for k, m in self.matches.items() if m["day"] < keep_from]:
                    del self.matches[k]

    def rematch(self, only_day: str | None = None):
        """Track -> person for every indexed face (or one day's), from the current examples."""
        with self.lock:
            examples = [(e["vec"], p["id"]) for p in self.people for e in p["examples"]]
            ex = np.asarray([v for v, _ in examples], np.float32) if examples else np.zeros((0, 1), np.float32)
            owners = [o for _, o in examples]
            names = {p["id"]: p for p in self.people}
            days = [only_day] if only_day else list(self.days)
            if not only_day:
                self.matches = {}
            for day in days:
                d = self.days.get(day)
                if not d or not len(d["ids"]):
                    continue
                near = closest(d["vec"].astype(np.float32), ex, owners)
                by_track: dict[str, list] = {}
                for i, (p, s, m) in enumerate(near):
                    hit = (p, s) if p and s >= self.threshold and m >= MARGIN else (None, s)
                    by_track.setdefault(d["tracks"][i], []).append((hit, m))
                for track, rs in by_track.items():
                    p, s, m = track_match([r for r, _ in rs], [m for _, m in rs])
                    if p:
                        self.matches[track] = {"person": p, "name": names[p]["name"], "ignore": names[p].get("ignore", False),
                                               "score": round(s, 3), "margin": round(m, 3), "day": day}
                    else:
                        self.matches.pop(track, None)

    def matches_since(self, after: float) -> dict:
        day = utc_day(after)
        with self.lock:
            return {k: {x: v for x, v in m.items() if x != "day"} for k, m in self.matches.items() if m["day"] >= day}

    def faces_of(self, tracks: set[str]) -> list[dict]:
        """Faces of the given tracks with who each one is (named example, matched, or nobody yet)."""
        with self.lock:
            owner = {e["id"]: p for p in self.people for e in p["examples"]}
            out = []
            for d in self.days.values():
                for i, fid in enumerate(d["ids"]):
                    if d["tracks"][i] in tracks:
                        out.append(self._row(d, i, owner))
            return sorted(out, key=lambda r: (r["t"], r["id"]))

    def unnamed(self, after: float, cameras: set | None, limit: int) -> list[dict]:
        """Recent tracks with faces that no one has been matched to, newest first, best faces first in each."""
        with self.lock:
            owner = {e["id"]: p for p in self.people for e in p["examples"]}
            tracks: dict[str, dict] = {}
            for day, d in self.days.items():
                if day < utc_day(after):
                    continue
                for i, fid in enumerate(d["ids"]):
                    tr = d["tracks"][i]
                    if d["ts"][i] < after or (cameras and d["cams"][i] not in cameras) or tr in self.matches or fid in owner:
                        continue
                    t = tracks.setdefault(tr, {"track": tr, "camera": str(d["cams"][i]), "t": float(d["ts"][i]), "faces": []})
                    t["t"] = min(t["t"], float(d["ts"][i]))
                    t["faces"].append(self._row(d, i, owner))
            rows = sorted(tracks.values(), key=lambda r: -r["t"])[:limit]
            for r in rows:
                r["faces"].sort(key=lambda f: -f["w"])
            return rows

    def _row(self, d: dict, i: int, owner: dict) -> dict:
        fid, tr = d["ids"][i], d["tracks"][i]
        p = owner.get(fid)
        m = self.matches.get(tr)
        return {"id": str(fid), "track": str(tr), "camera": str(d["cams"][i]), "t": float(d["ts"][i]), "w": round(float(d["w"][i])),
                "example": p["id"] if p else None, "person": (p or {}).get("id") or (m or {}).get("person")}

    def crop(self, face_id: str) -> Path | None:
        if not ID.fullmatch(face_id):
            return None
        ex = self.root / "examples" / f"{face_id}.jpg"
        if ex.exists():
            return ex
        with self.lock:
            hit = self._face(face_id)
        if hit is None:
            return None
        p = self.root / "crops" / hit[0] / f"{face_id}.jpg"
        return p if p.exists() else None

    def count(self) -> int:
        with self.lock:
            return sum(len(d["ids"]) for d in self.days.values())


class FaceModels:
    """YuNet finds and SFace aligns faces; the vectors come from ArcFace R50 (OpenVINO, the iGPU if it agrees with the CPU)
    when face_arcface_r50.xml is there, else from SFace."""

    def __init__(self, models: Path, device: str = os.environ.get("PORCHLIGHT_FACE_DEVICE", "GPU")):
        import cv2
        self.cv2 = cv2
        self.det = cv2.FaceDetectorYN.create(str(models / "face_detection_yunet_2023mar.onnx"), "", (320, 320), MIN_SCORE)
        self.rec = cv2.FaceRecognizerSF.create(str(models / "face_recognition_sface_2021dec.onnx"), "")
        self.lock = threading.Lock()
        self.arc = None
        self.device = "CPU"
        self.name = "sface"
        xml = models / "face_arcface_r50.xml"
        if xml.exists():
            import openvino as ov
            core = ov.Core()
            cpu = core.compile_model(str(xml), "CPU", {"INFERENCE_NUM_THREADS": "2"})
            self.arc, self.name = cpu, "arcface-r50"
            if device == "GPU" and "GPU" in core.available_devices:
                try:
                    gpu = core.compile_model(str(xml), "GPU", {"PERFORMANCE_HINT": "LATENCY"})
                    probe = np.random.default_rng(7).uniform(-1, 1, (2, 3, 112, 112)).astype(np.float32)
                    a, b = unit(cpu(probe)[0]), unit(gpu(probe)[0])
                    agree = float((a * b).sum(1).min())
                    if agree > 0.99:  # FP16 on this GPU gives the CPU's answers (D-FINE didn't: check, don't assume)
                        self.arc, self.device = gpu, "GPU"
                    else:
                        print(f"faces: the GPU's ArcFace answers differ from the CPU's (cosine {agree:.3f}), using the CPU", flush=True)
                except Exception as e:  # noqa: BLE001 — no GPU after all: the CPU works
                    print(f"faces: no GPU for ArcFace ({type(e).__name__}: {e}), using the CPU", flush=True)
        print(f"faces: vectors from {self.name} on {self.device}", flush=True)

    def embed(self, aligned: list) -> np.ndarray:
        """Vectors for aligned 112x112 BGR close-ups, in one batch."""
        if not aligned:
            return np.zeros((0, 512 if self.arc is not None else 128), np.float32)
        with self.lock:
            if self.arc is not None:
                x = np.stack([self.cv2.cvtColor(a, self.cv2.COLOR_BGR2RGB) for a in aligned]).astype(np.float32)
                return np.asarray(self.arc(((x - 127.5) / 127.5).transpose(0, 3, 1, 2))[0], np.float32)
            return np.stack([self.rec.feature(a).flatten() for a in aligned]).astype(np.float32)

    def find(self, bgr: np.ndarray, box) -> tuple[list[tuple[np.ndarray, float, float, bytes]], int]:
        """(aligned close-up, width in pixels, score, jpg) for the clear, roughly frontal faces inside the normalised
        box, and how many faces YuNet saw there at all."""
        cv2 = self.cv2
        H, W = bgr.shape[:2]
        x1, y1, x2, y2 = grow(box, 0.15)
        crop = bgr[int(y1 * H):int(y2 * H), int(x1 * W):int(x2 * W)]
        if crop.shape[0] < 40 or crop.shape[1] < 40:
            return [], 0
        scale = 2.0 if crop.shape[0] < 600 else 1.0  # small people: YuNet finds more faces upscaled
        big = cv2.resize(crop, None, fx=scale, fy=scale, interpolation=cv2.INTER_LINEAR) if scale != 1 else crop
        out = []
        with self.lock:
            self.det.setInputSize((big.shape[1], big.shape[0]))  # one detector, resized per picture
            _, found = self.det.detect(big)
            found = found if found is not None else []
            for f in found:
                if f[2] / scale < MIN_WIDTH or not frontal(f):
                    continue
                aligned = self.rec.alignCrop(big, f)
                ok, jpg = cv2.imencode(".jpg", aligned, [cv2.IMWRITE_JPEG_QUALITY, 90])
                if ok:
                    out.append((aligned, float(f[2] / scale), float(f[14]), jpg.tobytes()))
        return out, len(found)


def frame_at(recordings: Path, camera: str, t: float, decode) -> np.ndarray | None:
    """The full-resolution frame at time t from the camera's 10 s recording segments (<camera>/<day>/<HH>/<MM-SS>.ts, UTC,
    named by when each starts). Segments are cut on keyframes, so an hour's first one starts a few seconds in and its
    first seconds are the tail of the hour before's last segment: that folder is read too (public review 5.6)."""
    best: tuple[float, Path] | None = None
    for h in (t, t - 3600):
        u = datetime.fromtimestamp(h, timezone.utc).replace(minute=0, second=0, microsecond=0)
        d = recordings / camera / u.strftime("%Y-%m-%d") / u.strftime("%H")
        try:
            names = os.listdir(d)
        except OSError:
            continue
        for x in names:
            if not x.endswith(".ts"):
                continue
            try:
                start = u.replace(minute=int(x[:2]), second=int(x[3:5])).timestamp()
            except ValueError:
                continue
            if start <= t and (best is None or start > best[0]):
                best = (start, d / x)
        if best is not None:  # this hour has one: newer than anything in the hour before
            break
    if best is None:
        return None
    start, seg = best
    off = t - start
    if off > 15:  # a gap in the recording
        return None
    try:
        p = subprocess.run(["ffmpeg", "-v", "quiet", "-ss", f"{off:.2f}", "-i", str(seg), "-frames:v", "1",
                            "-f", "image2pipe", "-vcodec", "png", "-"], capture_output=True, timeout=20)
    except subprocess.TimeoutExpired:  # a corrupt or half-written segment: no frame from it (REC-3)
        return None
    return decode(p.stdout) if p.stdout else None


def face_cameras(config_path: str) -> tuple[set[str], Path]:
    """Cameras with faces on, and where recordings live (re-read every pass: cameras come and go in the app)."""
    try:
        cfg = json.loads(Path(config_path).read_text())
    except (OSError, ValueError):
        return set(), Path("/media/porchlight/recordings")
    return ({c["id"] for c in cfg.get("cameras", []) if c.get("faces")},
            Path(cfg.get("recordingsDir", "/media/porchlight/recordings")))


def finished_tracks(events_dir: Path, cameras: set[str], keep_from: str, now: float) -> list[tuple[str, dict]]:
    """(day, track) for finished person tracks on these cameras: start and end boxes, newest day first."""
    out = []
    for f in sorted(events_dir.glob("*.jsonl"), reverse=True):
        day = f.stem
        if day < keep_from:
            continue
        starts: dict[str, list] = {}
        try:
            with f.open() as fh:
                for line in fh:
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    if r.get("label") != "person" or r.get("camera") not in cameras or not r.get("box"):
                        continue
                    if r.get("type") == "start":
                        starts[r["id"]] = r["box"]
                    elif r.get("type") == "end" and r.get("end") and now - r["end"] > SETTLE_S:
                        out.append((day, {"id": r["id"], "camera": r["camera"], "start": r["start"], "end": r["end"],
                                          "start_box": starts.get(r["id"], r["box"]), "end_box": r["box"]}))
        except OSError:
            continue
    return out


def index_track(faces: Faces, models: FaceModels, recordings: Path, day: str, tr: dict, decode) -> int:
    found = []
    for k, (t, which) in enumerate(times(tr["start"], tr["end"])):
        img = frame_at(recordings, tr["camera"], t, decode)
        if img is None:
            continue
        box = tr["start_box"] if which == "start" else tr["end_box"] if which == "end" else union(tr["start_box"], tr["end_box"])
        got, seen = models.find(img, box)
        if which == "both" and seen != 1:  # mid-visit, the track's box is unknown: only when it can only be them
            continue
        for j, (aligned, w, score, jpg) in enumerate(got):
            found.append({"id": f"{tr['id']}-{k:02d}{j}", "aligned": aligned, "t": t, "w": w, "score": score, "jpg": jpg})
    vecs = models.embed([f["aligned"] for f in found])
    for f, v in zip(found, vecs):
        f["vec"] = v
        del f["aligned"]
    found.sort(key=lambda f: -(f["w"] * f["score"]))
    kept: list[dict] = []
    for f in found:  # the same picture twice (a stalled stream, a still person) adds nothing
        if all(float(unit(f["vec"]) @ unit(k["vec"])) < DUPLICATE for k in kept):
            kept.append(f)
    faces.add(day, tr["id"], tr["camera"], kept[:PER_TRACK])
    return len(kept[:PER_TRACK])
