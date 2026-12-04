#!/usr/bin/env python3
"""Porchlight visual search: CLIP (ViT-B/32, OpenVINO FP16, on the CPU) over every detection's close-up.

Everything stays on this machine, so indoor cameras are searchable too (indoor frames never leave the house).

- Indexer: every INDEX_EVERY_S, embeds the `<id>-crop.jpg` of detector tracks it hasn't seen (newest day first, so a
  fresh install backfills from today backwards). Vectors per UTC day in $STATE_DIRECTORY/vectors/YYYY-MM-DD.npz
  (float16 [N, 512] + ids, cameras, starts). Days older than KEEP_DAYS are dropped with the detector's own pruning.
- Search: POST http://127.0.0.1:8092/search {"q": "red pickup", "after": ts, "before": ts, "cameras": [...], "k": 40}
  → {"hits": [{"id": track id, "camera", "start", "score"}]} best first (cosine similarity of normalised vectors).
- Faces (faces.py, cameras with "faces": true, when the face models are present): who each person track is.
  GET /faces/matches?after=ts → {"matches": {track: {person, name, ignore, score, margin}}, "threshold"};GET /faces/unnamed?after&cameras&limit;
  POST /faces/of {"tracks": [...]}; GET /faces/crop/<face>.jpg; GET /faces/people; POST /faces/name
  {"faces": [...], "person": id | "name": "...", "ignore": bool}; POST /faces/unname {"faces": [...]}; POST /faces/delete {"faces": [...]};
  POST /faces/person {"id", "name"? , "delete"?}.
- More like this: POST /similar {"id": track, "after", "before", "cameras", "k"} → {"hits": [...]} like /search, ranked by
  that close-up's own vector (the track itself left out); 404 when the track isn't indexed.
- Alerts described in words (the app's watches.ts): POST /score {"texts": [...], "ids": [...]} → {"scores": {id: [one
  score per text]}, "missing": [ids not indexed yet]}; POST /spread {"texts": [...], "after", "cameras"} → {"spread":
  [{camera: {"mean", "sd", "n"}}, one per text]}: how a phrase scores across each camera's close-ups, so a match can be
  judged against that camera's usual scores (they differ a lot: "white pickup" is 0.20 on the porch, 0.09 in the yard).
- Marked incorrect (the app's feedback.ts): POST /vectors {"ids": [...], "crops": {id: "YYYY-MM-DD/<id>.jpg"}} →
  {"vectors": {id: base64 float16 [512]}}; a close-up not indexed yet is embedded on the spot from its crop, so a
  look-alike of a marked false detection can be caught before its push goes out.
"""
from __future__ import annotations

import json
import os
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl

import cv2
import numpy as np
import openvino as ov

import faces as fc
from clip_tokenizer import Tokenizer

DETECT = Path(os.environ.get("PORCHLIGHT_DETECT_DIR", "/var/lib/porchlight-detect"))
STATE = Path(os.environ.get("STATE_DIRECTORY", "/var/lib/porchlight-search"))
MODELS = Path(os.environ.get("PORCHLIGHT_CLIP_DIR", "/opt/porchlight-models"))
PORT = int(os.environ.get("PORCHLIGHT_SEARCH_PORT", "8092"))
HOST = os.environ.get("PORCHLIGHT_SEARCH_HOST", "127.0.0.1")  # containers: 0.0.0.0 on the private compose network
METRICS = Path(os.environ.get("PORCHLIGHT_METRICS", "/var/lib/prometheus/node-exporter/porchlight_search.prom"))
CONFIG = os.environ.get("PORCHLIGHT_CONFIG", "/etc/porchlight/porchlight.json")
ZONES = Path(os.environ.get("PORCHLIGHT_ZONES", "/var/lib/porchlight/zones.json"))
INDEX_EVERY_S = 20
BATCH = 16
KEEP_DAYS = 14
MEAN = np.array([0.48145466, 0.4578275, 0.40821073], np.float32)
STD = np.array([0.26862954, 0.26130258, 0.27577711], np.float32)


def utc_day(t: float) -> str:
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%d")


def preprocess(bgr: np.ndarray, size: int = 224) -> np.ndarray:
    """CLIP's preprocessing: shortest side to 224 (bicubic), centre crop, RGB, normalise, CHW."""
    h, w = bgr.shape[:2]
    s = size / min(h, w)
    img = cv2.resize(bgr, (max(size, round(w * s)), max(size, round(h * s))), interpolation=cv2.INTER_CUBIC)
    h, w = img.shape[:2]
    y, x = (h - size) // 2, (w - size) // 2
    img = cv2.cvtColor(img[y:y + size, x:x + size], cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    return ((img - MEAN) / STD).transpose(2, 0, 1)


class Index:
    """Per-day vectors in memory, persisted per day. Thread-safe (indexer writes, HTTP reads)."""

    def __init__(self, root: Path):
        self.root = root / "vectors"
        self.root.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.days: dict[str, dict] = {}
        self.dirty: set[str] = set()
        for f in self.root.glob("*.tmp.npz"):  # a write cut short
            f.unlink(missing_ok=True)
        for f in sorted(self.root.glob("*.npz")):
            try:
                z = np.load(f, allow_pickle=False)
                ids = list(z["ids"])
                # final: the vector is of the track's last close-up (older files count as final: no re-embed burst)
                final = [bool(x) for x in z["final"]] if "final" in z.files else [True] * len(ids)
                self.days[f.stem] = {"vec": z["vec"], "ids": ids, "cams": list(z["cams"]), "starts": z["starts"], "final": final}
            except Exception as e:  # noqa: BLE001 — a file cut short by a power cut crash-looped the service (REC-4)
                fc.set_aside(f, e)  # the indexer rebuilds that day from the close-ups

    def known(self, day: str) -> set:
        with self.lock:
            return set(self.days.get(day, {}).get("ids", []))

    def final(self, day: str) -> set:
        """Ids whose vector is of the close-up the track ended with."""
        with self.lock:
            d = self.days.get(day, {})
            return {i for i, f in zip(d.get("ids", []), d.get("final", [])) if f}

    def add(self, day: str, ids, cams, starts, vecs: np.ndarray, final=None):
        """Add vectors; an id already there gets the new one (its close-up was rewritten at track end)."""
        final = [True] * len(ids) if final is None else list(final)
        with self.lock:
            d = self.days.setdefault(day, {"vec": np.zeros((0, vecs.shape[1]), np.float16), "ids": [], "cams": [],
                                           "starts": np.zeros(0), "final": []})
            at = {i: j for j, i in enumerate(d["ids"])}
            new = [k for k, i in enumerate(ids) if i not in at]
            for k, i in enumerate(ids):
                if i in at:
                    d["vec"][at[i]] = vecs[k].astype(np.float16)
                    d["final"][at[i]] = final[k]
            d["vec"] = np.concatenate([d["vec"], vecs[new].astype(np.float16)])
            d["ids"] += [ids[k] for k in new]
            d["cams"] += [cams[k] for k in new]
            d["starts"] = np.concatenate([d["starts"], np.asarray([starts[k] for k in new], np.float64)])
            d["final"] += [final[k] for k in new]
            self.dirty.add(day)

    def flush(self):
        """Write the days that changed (once per indexer pass, not per batch: a backfill would rewrite a day ~300x)."""
        with self.lock:
            for day in sorted(self.dirty):
                d = self.days.get(day)
                if d is None:
                    continue
                tmp = self.root / f"{day}.{os.getpid()}.tmp.npz"
                np.savez(tmp, vec=d["vec"], ids=np.array(d["ids"]), cams=np.array(d["cams"]), starts=d["starts"],
                         final=np.array(d["final"], bool))
                os.replace(tmp, self.root / f"{day}.npz")
            self.dirty.clear()

    def prune(self, keep_from: str):
        with self.lock:
            for day in [d for d in self.days if d < keep_from]:
                del self.days[day]
                self.dirty.discard(day)
                (self.root / f"{day}.npz").unlink(missing_ok=True)

    def search(self, q: np.ndarray, after: float, before: float, cameras: set | None, k: int) -> list[dict]:
        hits = []
        with self.lock:
            for day, d in self.days.items():
                if not len(d["ids"]) or day < utc_day(after) or day > utc_day(before):
                    continue
                sel = (d["starts"] >= after) & (d["starts"] <= before)
                if cameras:
                    sel &= np.isin(np.array(d["cams"]), list(cameras))
                idx = np.nonzero(sel)[0]
                if not len(idx):
                    continue
                scores = d["vec"][idx].astype(np.float32) @ q
                for i in np.argsort(-scores)[:k]:
                    j = idx[i]
                    hits.append({"id": str(d["ids"][j]), "camera": str(d["cams"][j]), "start": float(d["starts"][j]),
                                 "score": round(float(scores[i]), 4)})
            return sorted(hits, key=lambda h: -h["score"])[:k]

    def count(self) -> int:
        with self.lock:
            return sum(len(d["ids"]) for d in self.days.values())

    def vectors(self, ids: set) -> dict[str, np.ndarray]:
        """The vectors of these track ids (float32), where indexed."""
        out = {}
        with self.lock:
            for d in self.days.values():
                for j, i in enumerate(d["ids"]):
                    if i in ids:
                        out[str(i)] = d["vec"][j].astype(np.float32)
        return out

    def spread(self, qs: np.ndarray, after: float, cameras: set | None) -> list[dict]:
        """Per text (rows of qs) and camera: mean, standard deviation and count of the scores since `after`."""
        by_cam: dict[str, list[np.ndarray]] = {}
        with self.lock:
            for day, d in self.days.items():
                if not len(d["ids"]) or day < utc_day(after):
                    continue
                cams = np.array(d["cams"])
                sel = d["starts"] >= after
                for cam in set(cams[sel].tolist()):
                    if cameras and cam not in cameras:
                        continue
                    idx = np.nonzero(sel & (cams == cam))[0]
                    by_cam.setdefault(cam, []).append(d["vec"][idx].astype(np.float32) @ qs.T)
        out: list[dict] = [{} for _ in range(len(qs))]
        for cam, parts in by_cam.items():
            s = np.concatenate(parts)  # [n, texts]
            for t in range(len(qs)):
                out[t][cam] = {"mean": round(float(s[:, t].mean()), 4), "sd": round(float(s[:, t].std()), 4), "n": int(len(s))}
        return out


class Clip:
    def __init__(self, models: Path):
        core = ov.Core()
        cfg = {"PERFORMANCE_HINT": "LATENCY", "INFERENCE_NUM_THREADS": "2"}  # leave cores for go2rtc, recorders, the app
        self.image = core.compile_model(str(models / "clip-image.xml"), "CPU", cfg)
        self.text = core.compile_model(str(models / "clip-text.xml"), "CPU", cfg)
        self.tok = Tokenizer()
        self.lock = threading.Lock()
        self.cache: dict[str, np.ndarray] = {}

    def embed_images(self, batch: np.ndarray) -> np.ndarray:
        with self.lock:
            return self.image(batch)[0]

    def embed_text(self, q: str) -> np.ndarray:
        cached = self.cache.get(q)
        if cached is not None:
            return cached
        with self.lock:
            v = self.text(self.tok([q]))[0][0]
        v = v / np.linalg.norm(v)
        if len(self.cache) > 500:  # the watches' phrases are asked about every few seconds; searches come and go
            self.cache.clear()
        self.cache[q] = v
        return v


def pending(index: Index, now: float) -> list[tuple[str, dict]]:
    """Tracks with a close-up the index doesn't have yet, newest day first. The detector writes the close-up at
    confirmation and again at track end from the best frame (the picture the app shows and Mark incorrect keeps). A
    track indexed from its start is indexed again when its end record scores higher (a different frame), so More like
    this and the look-alike check compare the picture people saw (REC-6). Watches already scored the first one."""
    out = []
    for f in sorted((DETECT / "events").glob("*.jsonl"), reverse=True):
        day = f.stem
        if day < utc_day(now - KEEP_DAYS * 86400):
            continue
        known, final = index.known(day), index.final(day)
        seen, first_score = {}, {}
        try:
            with f.open() as fh:
                for line in fh:
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    if r.get("snapshot") and r.get("id") not in unreadable:
                        first_score.setdefault(r["id"], r.get("score", 0))
                        seen[r["id"]] = r  # the last one wins: the end record once the track is over
        except OSError:
            continue
        out += [(day, r) for i, r in seen.items()
                if i not in known or (i not in final and r.get("type") == "end" and r.get("score", 0) > first_score[i])]
    return out


stats = {"indexed": 0, "errors": 0, "searches": 0, "last_index": 0.0, "faces": 0, "face_tracks": 0, "face_errors": 0,
         "last_faces": 0.0, "face_track_errors": 0}
# tracks whose face indexing raised, and how often: skipped after FACE_TRIES until the service restarts (not marked
# done, so a passing fault, a GPU hiccup, never loses their faces for good)
face_failures: dict[str, int] = {}
FACE_TRIES = 3
unreadable: set = set()  # close-ups that are gone (pruned): don't retry every pass


def index_pass(index: Index, clip: Clip, now: float) -> int:
    todo = pending(index, now)
    done = 0
    flushed = time.monotonic()
    for i in range(0, len(todo), BATCH):
        if time.monotonic() - flushed > 60:  # a long backfill keeps its progress if restarted
            index.flush()
            flushed = time.monotonic()
        chunk = todo[i:i + BATCH]
        ids, cams, starts, imgs, final = [], [], [], [], []
        for day, r in chunk:
            crop = DETECT / "snapshots" / r["snapshot"].replace(".jpg", "-crop.jpg")
            img = cv2.imread(str(crop))
            if img is None:
                if now - r["start"] > 600:  # long gone, not just not written yet
                    unreadable.add(r["id"])
                continue
            ids.append(r["id"]); cams.append(r["camera"]); starts.append(r["start"]); imgs.append(preprocess(img))
            final.append(r.get("type") == "end")
        if imgs:
            vecs = clip.embed_images(np.stack(imgs))
            by_day: dict[str, list[int]] = {}
            for j, (day, r) in enumerate([c for c in chunk if c[1]["id"] in ids]):
                by_day.setdefault(day, []).append(j)
            for day, js in by_day.items():
                index.add(day, [ids[j] for j in js], [cams[j] for j in js], [starts[j] for j in js], vecs[js],
                          [final[j] for j in js])
            done += len(imgs)
    index.flush()
    stats["indexed"] += done
    stats["last_index"] = now
    index.prune(utc_day(now - KEEP_DAYS * 86400))
    return done


def privacy_areas() -> dict[str, list] | None:
    """camera -> its privacy polygons (zone kind "privacy") from the app's zones.json; None when it can't be read."""
    try:
        cams = json.loads(ZONES.read_text()).get("cameras", {})
    except FileNotFoundError:
        return {}
    except (OSError, ValueError, AttributeError) as e:
        print(f"zones: {e}", flush=True)
        return None
    return {cid: [z["points"] for z in zs if isinstance(z, dict) and z.get("kind") == "privacy" and len(z.get("points") or []) >= 3]
            for cid, zs in cams.items() if isinstance(zs, list)}


def black_out(img: np.ndarray | None, polys: list) -> np.ndarray | None:
    """The frame with these polygons (0..1 fractions) black, grown by a pixel (faces come from the full recording,
    which isn't masked: a face in a neighbour's window must never become a close-up)."""
    if img is None or not polys:
        return img
    h, w = img.shape[:2]
    m = np.zeros((h, w), np.uint8)
    for poly in polys:
        cv2.fillPoly(m, [np.array([[round(x * w), round(y * h)] for x, y in poly], np.int32)], 255)
    img[cv2.dilate(m, np.ones((3, 3), np.uint8)) > 0] = 0
    return img


def faces_pass(faces: fc.Faces, models: fc.FaceModels, now: float) -> int:
    cameras, recordings = fc.face_cameras(CONFIG)
    privacy = privacy_areas()
    if privacy is None:  # zones unreadable: which areas to hide is unknown, so no faces this pass
        return 0
    keep_from = utc_day(now - KEEP_DAYS * 86400)
    done = 0
    for day, tr in fc.finished_tracks(DETECT / "events", cameras, keep_from, now):
        if faces.is_done(day, tr["id"]) or face_failures.get(tr["id"], 0) >= FACE_TRIES:
            continue
        polys = privacy.get(tr.get("camera"), [])
        try:
            done += fc.index_track(faces, models, recordings, day, tr,
                                   lambda b, polys=polys: black_out(cv2.imdecode(np.frombuffer(b, np.uint8), cv2.IMREAD_COLOR), polys))
        except Exception as e:  # noqa: BLE001 — one bad track used to stop every track behind it, every pass (REC-3)
            face_failures[tr["id"]] = face_failures.get(tr["id"], 0) + 1
            stats["face_track_errors"] += 1
            print(f"faces: track {tr['id']} failed ({face_failures[tr['id']]} of {FACE_TRIES}): {type(e).__name__}: {e}",
                  flush=True)
            continue
        stats["face_tracks"] += 1
    stats["faces"] += done
    stats["last_faces"] = now
    faces.prune(keep_from)
    return done


def faces_loop(faces: fc.Faces, models: fc.FaceModels):
    while True:
        t = time.time()
        try:
            n = faces_pass(faces, models, t)
            if n:
                print(f"faces: {n} new ({faces.count()} kept, {time.time() - t:.1f}s)", flush=True)
        except Exception as e:  # noqa: BLE001 — keep going whatever one pass hit
            stats["face_errors"] += 1
            print(f"faces pass failed: {type(e).__name__}: {e}", flush=True)
        time.sleep(INDEX_EVERY_S)


def write_metrics(index: Index, faces: fc.Faces | None = None):
    lines = ["# TYPE porchlight_search_vectors gauge", f"porchlight_search_vectors {index.count()}",
             "# TYPE porchlight_search_indexed_total counter", f"porchlight_search_indexed_total {stats['indexed']}",
             "# TYPE porchlight_search_searches_total counter", f"porchlight_search_searches_total {stats['searches']}",
             "# TYPE porchlight_search_last_index_timestamp_seconds gauge",
             f"porchlight_search_last_index_timestamp_seconds {stats['last_index']:.0f}"]
    if faces is not None:
        lines += ["# TYPE porchlight_faces_kept gauge", f"porchlight_faces_kept {faces.count()}",
                  "# TYPE porchlight_faces_tracks_total counter", f"porchlight_faces_tracks_total {stats['face_tracks']}",
                  "# TYPE porchlight_faces_errors_total counter", f"porchlight_faces_errors_total {stats['face_errors']}",
                  "# HELP porchlight_faces_track_errors_total Tracks whose face indexing failed (each is skipped, the rest go on)",
                  "# TYPE porchlight_faces_track_errors_total counter",
                  f"porchlight_faces_track_errors_total {stats['face_track_errors']}",
                  "# TYPE porchlight_faces_last_pass_timestamp_seconds gauge",
                  f"porchlight_faces_last_pass_timestamp_seconds {stats['last_faces']:.0f}"]
    try:
        tmp = METRICS.with_suffix(".tmp")
        tmp.write_text("\n".join(lines) + "\n")
        os.replace(tmp, METRICS)
    except OSError as e:
        print(f"metrics: {e}", flush=True)


def cameras_of(req: dict) -> set | None:
    """The request's camera filter: a list of names (a string used to become a set of its letters, REC-10)."""
    cams = req.get("cameras") or []
    if not isinstance(cams, list) or not all(isinstance(c, str) for c in cams):
        raise ValueError("cameras must be a list of names")
    return set(cams) or None


def make_handler(index: Index, clip: Clip, faces: fc.Faces | None = None):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):  # quiet
            pass

        def _json(self, code: int, body: dict):
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _body(self) -> dict:
            n = int(self.headers.get("content-length", "0"))
            return json.loads(self.rfile.read(max(0, min(n, 65536))) or b"{}")  # read(-n) reads to EOF (REC-10)

        def do_GET(self):
            if self.path == "/healthz":
                return self._json(200, {"ok": True, "vectors": index.count(), "faces": faces.count() if faces else None})
            if self.path.startswith("/faces/"):
                return self._faces_get()
            self._json(404, {"error": "not found"})

        def _faces_get(self):
            if faces is None:
                return self._json(404, {"error": "faces are off (no face models)"})
            path, _, query = self.path.partition("?")
            q = dict(parse_qsl(query))
            try:
                if path == "/faces/matches":
                    # threshold: the model's bar for a name (the app asks more before a name goes in an alert)
                    return self._json(200, {"matches": faces.matches_since(float(q.get("after", time.time() - 7 * 86400))),
                                            "threshold": faces.threshold})
                if path == "/faces/unnamed":
                    cams = set(filter(None, q.get("cameras", "").split(","))) or None
                    return self._json(200, {"tracks": faces.unnamed(float(q.get("after", time.time() - 7 * 86400)), cams,
                                                                     max(1, min(200, int(q.get("limit", 60)))))})
                if path == "/faces/people":
                    return self._json(200, {"people": faces.list_people()})
                if path.startswith("/faces/crop/") and path.endswith(".jpg"):
                    f = faces.crop(path[len("/faces/crop/"):-4])
                    if f is None:
                        return self._json(404, {"error": "not found"})
                    data = f.read_bytes()
                    self.send_response(200)
                    self.send_header("content-type", "image/jpeg")
                    self.send_header("content-length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return None
            except (ValueError, TypeError, OverflowError) as e:  # OverflowError: a time of 1e400 (REC-10)
                return self._json(400, {"error": str(e)})
            self._json(404, {"error": "not found"})

        def _faces_post(self):
            if faces is None:
                return self._json(404, {"error": "faces are off (no face models)"})
            try:
                req = self._body()
                ids = [str(x) for x in req.get("faces", [])][:200]
                if self.path == "/faces/of":
                    return self._json(200, {"faces": faces.faces_of({str(t) for t in req.get("tracks", [])[:500]})})
                if self.path == "/faces/name":
                    if not ids:
                        return self._json(400, {"error": "faces required"})
                    p = faces.add_examples(req.get("person"), ids, req.get("name"), bool(req.get("ignore")))
                    return self._json(200, {"person": p})
                if self.path == "/faces/delete":
                    faces.delete(ids)
                    return self._json(200, {"ok": True})
                if self.path == "/faces/unname":
                    faces.remove_examples(ids)
                    return self._json(200, {"ok": True})
                if self.path == "/faces/person":
                    faces.update_person(str(req.get("id", "")), req.get("name"), bool(req.get("delete")))
                    return self._json(200, {"ok": True})
            except KeyError as e:
                return self._json(404, {"error": str(e).strip("'")})
            except (ValueError, TypeError, OverflowError) as e:
                return self._json(400, {"error": str(e)})
            self._json(404, {"error": "not found"})

        def _texts(self, req: dict) -> np.ndarray:
            texts = [str(t).strip()[:200] for t in req.get("texts", [])][:20]
            if not texts or any(len(t) < 2 for t in texts):
                raise ValueError("texts required (1-20, 2-200 characters each)")
            return np.stack([clip.embed_text(f"a photo of {t}") for t in texts])

        def _words(self):
            try:
                req = self._body()
                now = time.time()
                if self.path == "/similar":
                    tid = str(req.get("id", ""))
                    v = index.vectors({tid}).get(tid)
                    if v is None:
                        return self._json(404, {"error": "that close-up isn't indexed"})
                    k = max(1, min(200, int(req.get("k", 40))))
                    cams = cameras_of(req)
                    hits = index.search(v, float(req.get("after", now - 7 * 86400)), float(req.get("before", now)), cams, k + 1)
                    stats["searches"] += 1
                    return self._json(200, {"hits": [h for h in hits if h["id"] != tid][:k]})
                if self.path == "/score":
                    qs = self._texts(req)
                    ids = {str(i) for i in req.get("ids", [])[:500]}
                    vecs = index.vectors(ids)
                    return self._json(200, {"scores": {i: [round(float(x), 4) for x in qs @ v] for i, v in vecs.items()},
                                            "missing": sorted(ids - vecs.keys())})
                if self.path == "/spread":
                    qs = self._texts(req)
                    cams = cameras_of(req)
                    return self._json(200, {"spread": index.spread(qs, float(req.get("after", now - KEEP_DAYS * 86400)), cams)})
            except (ValueError, TypeError, OverflowError) as e:
                return self._json(400, {"error": str(e)})
            self._json(404, {"error": "not found"})

        def _vectors(self):
            import base64
            try:
                req = self._body()
                ids = [str(i) for i in req.get("ids", [])][:200]
                crops = {str(k): str(v) for k, v in (req.get("crops") or {}).items()}
                have = index.vectors(set(ids))
                for i in [i for i in ids if i not in have and i in crops]:
                    rel = crops[i]
                    if ".." in rel or rel.startswith("/") or not rel.endswith(".jpg"):
                        continue
                    img = cv2.imread(str(DETECT / "snapshots" / rel.replace(".jpg", "-crop.jpg")))
                    if img is not None:
                        v = clip.embed_images(preprocess(img)[None])[0]
                        have[i] = (v / np.linalg.norm(v)).astype(np.float32)
                out = {i: base64.b64encode(v.astype(np.float16).tobytes()).decode() for i, v in have.items()}
                return self._json(200, {"vectors": out})
            except (ValueError, TypeError, OverflowError) as e:
                return self._json(400, {"error": str(e)})

        def do_POST(self):
            if self.path.startswith("/faces/"):
                return self._faces_post()
            if self.path in ("/similar", "/score", "/spread"):
                return self._words()
            if self.path == "/vectors":
                return self._vectors()
            if self.path != "/search":
                return self._json(404, {"error": "not found"})
            try:
                n = int(self.headers.get("content-length", "0"))
                req = json.loads(self.rfile.read(max(0, min(n, 8192))) or b"{}")
                q = str(req.get("q", "")).strip()[:200]
                if len(q) < 2:
                    return self._json(400, {"error": "q required"})
                now = time.time()
                after = float(req.get("after", now - 7 * 86400))
                before = float(req.get("before", now))
                cams = cameras_of(req)
                k = max(1, min(200, int(req.get("k", 40))))
                hits = index.search(clip.embed_text(f"a photo of {q}"), after, before, cams, k)
                stats["searches"] += 1
                self._json(200, {"hits": hits})
            except (ValueError, TypeError, OverflowError) as e:
                self._json(400, {"error": str(e)})

    return Handler


def main():
    index = Index(STATE)
    clip = Clip(MODELS)
    faces = None
    if (MODELS / "face_detection_yunet_2023mar.onnx").exists() and (MODELS / "face_recognition_sface_2021dec.onnx").exists():
        models = fc.FaceModels(MODELS)
        faces = fc.Faces(STATE, models.name, models.embed)
        threading.Thread(target=faces_loop, args=(faces, models), daemon=True).start()
    server = ThreadingHTTPServer((HOST, PORT), make_handler(index, clip, faces))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print(f"search on {HOST}:{PORT}; {index.count()} vectors loaded; faces {'on' if faces else 'off (no face models)'}", flush=True)
    while True:
        t = time.time()
        try:
            n = index_pass(index, clip, t)
            if n:
                print(f"indexed {n} ({index.count()} total, {time.time() - t:.1f}s)", flush=True)
        except Exception as e:  # noqa: BLE001 — keep serving searches whatever the indexer hit
            stats["errors"] += 1
            print(f"index pass failed: {type(e).__name__}: {e}", flush=True)
        write_metrics(index, faces)
        time.sleep(INDEX_EVERY_S)


if __name__ == "__main__":
    main()
