#!/usr/bin/env python3
"""Recorder upkeep, every minute (root, systemd timer on the reference install):

1. Retention: delete whole UTC-hour folders older than each camera's `record.days` (computed from the folder names,
   i.e. from what is actually on disk).
2. Events-only cameras (`record.eventsOnly`, the indoor panels): recorded continuously like the others, but once a
   segment is BUFFER_S old it is deleted unless it falls within PAD_S of activity from Porchlight's detector (its tracks,
   grouped like the app's moments). Indoor clips without keeping 39 GB a day of an empty kitchen.
3. Paused cameras (`pauseWhenHome`, the app's pause.json): segments recorded while the camera was paused are deleted
   once the recorder has closed them, whatever the detector saw (it isn't watching then). An open pause counts only
   up to the file's heartbeat (+ PAUSE_STALE_S): a dead app means the camera is kept again.
4. Watchdog: if a camera's newest segment is older than STALE_S, restart porchlight-record@<camera> (health = outcome,
   not "process alive").
5. Removed cameras (no longer in the config, e.g. removed in the app): their folders age out after ORPHAN_DAYS like
   any other recording, then the empty folder goes.
6. Space limit (Settings → This install → Storage, `storage.maxUsePercent` in the app's site.json, default 90): when
   the recordings disk is fuller than that, the oldest hour folders go first, across all cameras, never the hour being
   written. Every 10 minutes it also writes what each camera uses to storage.json for the app's Storage page.
7. Metrics: node-exporter textfile porchlight_recording.prom for Prometheus alerts.
"""
import json
import os
import shutil
import subprocess
import time
from datetime import datetime, timezone

CONFIG = os.environ.get("PORCHLIGHT_CONFIG", "/etc/porchlight/porchlight.json")
OUT = os.environ.get("PORCHLIGHT_RECORDING_METRICS", "/var/lib/prometheus/node-exporter/porchlight_recording.prom")
STALE_S = 60
EVENTS = os.path.join(os.environ.get("PORCHLIGHT_DETECT_DIR", "/var/lib/porchlight-detect"), "events")
WATCH = os.path.join(os.environ.get("PORCHLIGHT_DETECT_DIR", "/var/lib/porchlight-detect"), "watch")
PAUSE = os.environ.get("PORCHLIGHT_PAUSE", "/var/lib/porchlight/pause.json")
PAUSE_STALE_S = 180  # the app's pause.ts STALE_S
PAUSE_SETTLE_S = 30  # never touch a segment the recorder may still be writing
WATCH_SLACK_S = 75  # the detector logs what it watches once a minute
RESTARTS = os.environ.get("PORCHLIGHT_RECORDER_STATE", "/var/lib/porchlight/recorder-restarts.json")
SITE = os.environ.get("PORCHLIGHT_SITE", "/var/lib/porchlight/site.json")
STORAGE_STATE = os.environ.get("PORCHLIGHT_STORAGE_STATE", "/var/lib/porchlight/storage.json")
DEFAULT_MAX_USE = 90  # percent of the recordings disk
USAGE_EVERY_S = 600
BUFFER_S = 600  # keep everything this recent (moments still being decided)
PAD_S = 10  # kept before/after activity
GAP_S = 30  # same grouping gap as the app (momentGapSeconds)
ORPHAN_DAYS = 5  # recordings of a camera that was removed
FLOOR_S = 24 * 3600  # the space limit never deletes a camera's last day of footage...
HARD_PERCENT = 98  # ...unless the disk is this full


def write_safe(path: str, text: str, mode: int = 0o644):
    """Write path through a fresh .tmp and a rename. Root writes into folders the app user can write
    (/var/lib/porchlight, the node-exporter textfile folder): a plain open() there follows any link it planted
    (DEPLOY-1). O_EXCL|O_NOFOLLOW never opens a link, and the rename replaces one rather than writing through it."""
    tmp = path + ".tmp"
    try:
        os.unlink(tmp)
    except FileNotFoundError:
        pass
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), mode)
    with os.fdopen(fd, "w") as f:
        os.fchmod(f.fileno(), mode)
        f.write(text)
    os.replace(tmp, path)


def hour_start(day: str, hour: str):
    try:
        return datetime.strptime(f"{day} {hour}", "%Y-%m-%d %H").replace(tzinfo=timezone.utc).timestamp()
    except ValueError:
        return None


def newest_segment(base: str):
    """(mtime, path) of the newest .ts in the two newest hour folders."""
    best = (0.0, None)
    try:
        days = sorted((d for d in os.listdir(base) if len(d) == 10), reverse=True)[:2]
    except FileNotFoundError:
        return best
    hours = []
    for d in days:
        try:
            hours += [os.path.join(base, d, h) for h in os.listdir(os.path.join(base, d))]
        except FileNotFoundError:
            pass
    for hdir in sorted(hours, reverse=True)[:2]:
        with os.scandir(hdir) as it:
            for e in it:
                if e.name.endswith(".ts"):
                    m = e.stat().st_mtime
                    if m > best[0]:
                        best = (m, e.path)
    return best


def prune(base: str, days: float, now: float):
    removed, oldest = 0, None
    cutoff = now - days * 86400
    try:
        day_dirs = sorted(d for d in os.listdir(base) if len(d) == 10)
    except FileNotFoundError:
        return 0, None
    for d in day_dirs:
        dpath = os.path.join(base, d)
        for h in sorted(os.listdir(dpath)):
            start = hour_start(d, h)
            if start is None:
                continue
            if start + 3600 <= cutoff:
                shutil.rmtree(os.path.join(dpath, h), ignore_errors=True)
                removed += 1
            elif oldest is None:
                oldest = start
        if not os.listdir(dpath):
            os.rmdir(dpath)
    return removed, oldest


def prune_orphans(root: str, recorded: set, now: float, days: float = ORPHAN_DAYS) -> list:
    """Recordings of cameras no longer recorded: retention as usual, then the folder itself once empty."""
    out = []
    try:
        names = os.listdir(root)
    except FileNotFoundError:
        return out
    for cid in names:
        base = os.path.join(root, cid)
        if cid in recorded or not os.path.isdir(base):
            continue
        removed, _ = prune(base, days, now)
        if removed:
            out.append(f"{cid} (removed camera): pruned {removed} hour folder(s)")
        leftovers = [f for f in os.listdir(base) if f not in ("live.m3u8",) and not f.endswith(".tmp")]
        if not leftovers:
            shutil.rmtree(base, ignore_errors=True)
            out.append(f"{cid} (removed camera): folder gone")
    return out


def used_percent(root: str) -> float:
    st = os.statvfs(root)
    return 100.0 * (1 - st.f_bavail / st.f_blocks) if st.f_blocks else 0.0


def max_use_percent() -> float:
    """The space limit from the app's settings; 0 = no limit."""
    try:
        v = json.load(open(SITE)).get("storage", {}).get("maxUsePercent", DEFAULT_MAX_USE)
        return float(v) if v is not None else 0.0
    except (FileNotFoundError, ValueError, AttributeError):
        return float(DEFAULT_MAX_USE)


def hour_folders(root: str) -> list:
    """(hour start, path) of every recorded hour of every camera folder, oldest first."""
    out = []
    try:
        cams = [c for c in os.listdir(root) if os.path.isdir(os.path.join(root, c))]
    except FileNotFoundError:
        return out
    for cid in cams:
        base = os.path.join(root, cid)
        for d in (x for x in os.listdir(base) if len(x) == 10 and os.path.isdir(os.path.join(base, x))):
            for h in os.listdir(os.path.join(base, d)):
                start = hour_start(d, h)
                if start is not None:
                    out.append((start, os.path.join(base, d, h)))
    return sorted(out)


def disk_size(root: str) -> int:
    st = os.statvfs(root)
    return st.f_blocks * st.f_frsize


def on_root_fs(root: str) -> bool:
    """The recordings folder is on the system disk (not a disk of its own, e.g. the reference install's mp0 isn't mounted)."""
    return os.stat(root).st_dev == os.stat("/").st_dev


def prune_for_space(root: str, limit: float, now: float, used=used_percent, size=disk_size, rootfs=on_root_fs,
                    sizeof=None) -> int:
    """Delete the oldest hours (any camera) until the disk is under `limit` percent full. Never a camera's newest hour.

    It used to have no floor: a disk filled by something else (mp0 not mounted, so the rootfs took the recordings and
    the logs) emptied every recording in one pass (REC-2). Now a pass deletes at most what the overage needs, keeps
    every camera's last FLOOR_S unless the disk is HARD_PERCENT full, and does nothing when the recordings are on the
    system disk and aren't even half of what's used (the space isn't going to recordings)."""
    pct = used(root)
    if not limit or pct <= limit:
        return 0
    sizeof = sizeof or folder_bytes
    total = size(root)
    hours = hour_folders(root)
    sizes = {hpath: sizeof(hpath) for _, hpath in hours}
    if rootfs(root) and sum(sizes.values()) < 0.5 * pct / 100 * total:
        print(f"disk {pct:.0f}% full but recordings are {sum(sizes.values()) / 1e9:.1f} GB of it, on the system disk: "
              f"not deleting any (is the recordings disk mounted at {root}?)")
        return 0
    need = (pct - limit) / 100 * total
    floor = now - (0 if pct >= HARD_PERCENT else FLOOR_S)
    removed, freed = 0, 0
    newest = {}  # each camera's newest hour is the one being written: never deleted
    for start, hpath in hours:
        newest[os.path.dirname(os.path.dirname(hpath))] = hpath
    keep = set(newest.values())
    for start, hpath in hours:
        if freed >= need or used(root) <= limit:
            break
        if hpath in keep or start + 3600 > min(now, floor):
            continue
        shutil.rmtree(hpath, ignore_errors=True)
        removed += 1
        freed += sizes[hpath]
        day = os.path.dirname(hpath)
        if os.path.isdir(day) and not os.listdir(day):
            os.rmdir(day)
    return removed


def folder_bytes(path: str) -> int:
    total = 0
    for dirpath, _, files in os.walk(path):
        for f in files:
            try:
                total += os.lstat(os.path.join(dirpath, f)).st_size
            except FileNotFoundError:
                pass
    return total


def write_usage(root: str, cfg: dict, now: float, limit: float) -> None:
    """What each camera uses, for the app's Storage page (every USAGE_EVERY_S, it walks every file)."""
    try:
        if now - json.load(open(STORAGE_STATE)).get("at", 0) < USAGE_EVERY_S:
            return
    except (FileNotFoundError, ValueError):
        pass
    st = os.statvfs(root)
    cams = {}
    for cid in sorted(os.listdir(root)) if os.path.isdir(root) else []:
        base = os.path.join(root, cid)
        if not os.path.isdir(base):
            continue
        hours = [s for s, _ in hour_folders_one(base)]
        cams[cid] = {"bytes": folder_bytes(base), "oldest": hours[0] if hours else None}
    body = {"at": now, "dir": root, "size": st.f_blocks * st.f_frsize, "avail": st.f_bavail * st.f_frsize,
            "maxUsePercent": limit, "cameras": cams}
    os.makedirs(os.path.dirname(STORAGE_STATE), exist_ok=True)
    write_safe(STORAGE_STATE, json.dumps(body))


def hour_folders_one(base: str) -> list:
    out = []
    for d in sorted(x for x in os.listdir(base) if len(x) == 10 and os.path.isdir(os.path.join(base, x))):
        for h in sorted(os.listdir(os.path.join(base, d))):
            s = hour_start(d, h)
            if s is not None:
                out.append((s, os.path.join(base, d, h)))
    return out


def load_tracks(events_dir: str, since: float, now: float) -> dict:
    """camera -> [(start, end)] from the detector's day files; open tracks end now."""
    out: dict = {}
    seen: dict = {}
    day = since - since % 86400
    while day <= now:
        name = datetime.fromtimestamp(day, timezone.utc).strftime("%Y-%m-%d")
        try:
            with open(os.path.join(events_dir, f"{name}.jsonl")) as f:
                for line in f:
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    key = (r.get("camera"), r.get("id"))
                    prev = seen.get(key)
                    end = r.get("end") if r.get("type") == "end" else (prev[1] if prev else None)
                    seen[key] = (r["start"], end)
        except FileNotFoundError:
            pass
        day += 86400
    for (cam, _), (start, end) in seen.items():
        if end is None and now - start > 7200:  # never closed (crash): same 2 h cap as the app
            end = start + 7200
        out.setdefault(cam, []).append((start, end if end is not None else now))
    return out


def keep_windows(spans, gap=GAP_S, pad=PAD_S):
    """Merge activity spans closer than `gap`, then pad: the stretches of an events-only camera worth keeping."""
    merged = []
    for s, e in sorted(spans):
        if merged and s <= merged[-1][1] + gap:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    return [(s - pad, e + pad) for s, e in merged]


def load_watch(watch_dir: str, since: float, now: float) -> dict:
    """camera -> sorted times the detector logged it had live frames from that camera (once a minute)."""
    out: dict = {}
    day = since - since % 86400
    while day <= now:
        name = datetime.fromtimestamp(day, timezone.utc).strftime("%Y-%m-%d")
        try:
            with open(os.path.join(watch_dir, f"{name}.jsonl")) as f:
                for line in f:
                    try:
                        r = json.loads(line)
                        for cid in r["cameras"]:
                            out.setdefault(cid, []).append(float(r["t"]))
                    except (ValueError, KeyError, TypeError):
                        continue
        except FileNotFoundError:
            pass
        day += 86400
    for v in out.values():
        v.sort()
    return out


def watched_fn(times: list, slack: float = WATCH_SLACK_S):
    """t → was the detector watching this camera around t? (a watch line within `slack` seconds)"""
    import bisect

    def watched(t: float) -> bool:
        i = bisect.bisect_left(times, t - slack)
        return i < len(times) and times[i] <= t + slack
    return watched


def segments(base: str, segment_s: float = 10) -> list:
    """Every .ts of one camera as (start, end, path), oldest first. hls_time 10 with -c copy cuts on the first keyframe
    after 10 s, so a segment really runs to the next one's start (REC-7: taking 10 s deleted a few seconds past a
    resume or into a moment's lead-in). The last one, or one before a gap, gets segment_s twice (a long GOP)."""
    out = []
    for start, hpath in hour_folders_one(base):
        for name in os.listdir(hpath):
            if not name.endswith(".ts"):
                continue
            try:
                out.append((start + int(name[0:2]) * 60 + int(name[3:5]), os.path.join(hpath, name)))
            except ValueError:
                continue
    out.sort()
    cap = 2 * segment_s
    return [(t0, min(out[i + 1][0], t0 + cap) if i + 1 < len(out) and out[i + 1][0] > t0 else t0 + cap, path)
            for i, (t0, path) in enumerate(out)]


def prune_events_only(base: str, windows, now: float, buffer_s=BUFFER_S, segment_s=10, watched=None) -> int:
    """Delete segments older than buffer_s that don't overlap a keep window, but only from times the detector was
    watching (`watched`, default: always): a crashed or blind detector isn't "no activity". Returns how many."""
    removed = 0
    try:
        segs = segments(base, segment_s)
    except FileNotFoundError:
        return 0
    for t0, end, path in segs:
        if t0 > now - buffer_s:
            continue
        if any(t0 < we and end > ws for ws, we in windows):
            continue
        if watched is not None and not watched(t0):
            continue
        os.unlink(path)
        removed += 1
    return removed


def load_pause(path: str, now: float) -> dict:
    """camera -> [(from, to)] paused spans from the app's pause.json: closed history plus open pauses up to the heartbeat."""
    try:
        with open(path) as f:
            p = json.load(f)
    except (FileNotFoundError, ValueError, OSError):
        return {}
    out: dict = {}
    try:
        for s in p.get("history") or []:
            out.setdefault(s["camera"], []).append((float(s["from"]), float(s["to"])))
        until = min(now, float(p.get("at", 0)) + PAUSE_STALE_S)
        for cid, since in (p.get("paused") or {}).items():
            if float(since) < until:
                out.setdefault(cid, []).append((float(since), until))
    except (KeyError, TypeError, ValueError):
        return {}
    return out


def prune_paused(base: str, spans, now: float, segment_s=10, settle_s=PAUSE_SETTLE_S) -> int:
    """Delete segments that lie wholly inside a paused span and are older than settle_s. Returns how many."""
    if not spans:
        return 0
    removed = 0
    try:
        segs = segments(base, segment_s)
    except FileNotFoundError:
        return 0
    first = min(s for s, _ in spans)
    for t0, end, path in segs:
        if end <= first or end > now - settle_s:
            continue
        if any(s <= t0 and end <= e for s, e in spans):
            os.unlink(path)
            removed += 1
    return removed


def systemd_state(cid: str) -> dict:
    unit = f"porchlight-record@{cid}.service"
    out = subprocess.run(["systemctl", "show", unit, "-p", "ActiveState,SubState,ActiveEnterTimestampMonotonic,NRestarts"],
                         capture_output=True, text=True).stdout
    return dict(line.split("=", 1) for line in out.splitlines() if "=" in line)


def running_for(state: dict) -> float:
    """Seconds the recorder has been running, 0 unless it is running right now. ActiveEnterTimestampMonotonic keeps
    the last start while the unit waits out its backoff (SubState auto-restart, ActiveState activating), so on its own
    a recorder in a 75-300 s backoff looked "up" for minutes: upkeep then restarted it, which zeroed NRestarts and
    defeated RestartSteps (the reference install's journal 2026-11-23: about 90 dials an hour into a wedged camera instead of 12)."""
    if state.get("ActiveState") != "active" or state.get("SubState") != "running":
        return 0.0
    return time.monotonic() - int(state.get("ActiveEnterTimestampMonotonic") or 0) / 1e6


def systemd_uptime(cid: str) -> float:
    return running_for(systemd_state(cid))


def systemd_restart(cid: str) -> None:
    subprocess.run(["systemctl", "restart", f"porchlight-record@{cid}.service"], check=False)


def systemd_settle(cid: str, state=systemd_state) -> None:
    """The recorder has run STABLE_S: zero its restart count so the unit's backoff (RestartSteps) starts over. Never
    while it waits in a backoff (that would cancel the wait's step)."""
    st = state(cid)
    if running_for(st) > STALE_S and st.get("NRestarts", "") not in ("", "0"):
        subprocess.run(["systemctl", "reset-failed", f"porchlight-record@{cid}.service"], check=False)


def main(restart=systemd_restart, uptime=systemd_uptime, settle=systemd_settle):
    """One upkeep pass. systemd (the reference install) by default; the container supervisor passes its own
    restart/uptime/settle."""
    cfg = json.load(open(CONFIG))
    root = cfg.get("recordingsDir", "/media/porchlight/recordings")
    now = time.time()
    lines = [
        "# TYPE porchlight_recording_newest_segment_age_seconds gauge",
        "# TYPE porchlight_recording_oldest_hour_timestamp_seconds gauge",
        "# TYPE porchlight_recording_restarts_total counter",
    ]
    state_file = RESTARTS
    try:
        restarts = json.load(open(state_file))
    except (FileNotFoundError, ValueError):
        restarts = {}
    tracks = None
    paused = load_pause(PAUSE, now)
    for cam in cfg["cameras"]:
        rec = cam.get("record")
        if not rec:
            continue
        cid = cam["id"]
        base = os.path.join(root, cid)
        removed, oldest = prune(base, float(rec.get("days", 5)), now)
        if removed:
            print(f"{cid}: pruned {removed} hour folder(s)")
        if rec.get("eventsOnly"):
            if tracks is None:  # read once, as far back as the longest-kept events-only camera (N-1)
                since = now - max(float((c.get("record") or {}).get("days", 5)) for c in cfg["cameras"]
                                  if (c.get("record") or {}).get("eventsOnly")) * 86400
                tracks = load_tracks(EVENTS, since, now)
                watch = load_watch(WATCH, since, now)
            n = prune_events_only(base, keep_windows(tracks.get(cid, [])), now, watched=watched_fn(watch.get(cid, [])))
            if n:
                print(f"{cid}: dropped {n} segment(s) with no activity")
        n = prune_paused(base, paused.get(cid), now)
        if n:
            print(f"{cid}: dropped {n} segment(s) recorded while paused")
        mtime, _ = newest_segment(base)
        age = now - mtime if mtime else 1e9
        if age > STALE_S and uptime(cid) > STALE_S:
            print(f"{cid}: newest segment {age:.0f}s old, restarting its recorder")
            restart(cid)
            restarts[cid] = restarts.get(cid, 0) + 1
        elif uptime(cid) > STALE_S:
            settle(cid)
        lbl = f'{{camera="{cid}"}}'
        lines += [f"porchlight_recording_newest_segment_age_seconds{lbl} {min(age, 1e9):.0f}",
                  f"porchlight_recording_oldest_hour_timestamp_seconds{lbl} {oldest or 0:.0f}",
                  f"porchlight_recording_restarts_total{lbl} {restarts.get(cid, 0)}"]
    for msg in prune_orphans(root, {c["id"] for c in cfg["cameras"] if c.get("record")}, now):
        print(msg)
    limit = max_use_percent()
    n = prune_for_space(root, limit, now)
    if n:
        print(f"disk over {limit:.0f}%: deleted the oldest {n} hour folder(s)")
    try:
        write_usage(root, cfg, now, limit)
    except OSError as e:
        print(f"storage usage: {e}")
    os.makedirs(os.path.dirname(state_file), exist_ok=True)
    write_safe(state_file, json.dumps(restarts))
    st = os.statvfs(root)
    lines += ["# TYPE porchlight_recording_fs_avail_bytes gauge", f"porchlight_recording_fs_avail_bytes {st.f_bavail * st.f_frsize}",
              "# TYPE porchlight_recording_fs_size_bytes gauge", f"porchlight_recording_fs_size_bytes {st.f_blocks * st.f_frsize}"]
    lines.append(f"porchlight_recording_maint_last_run_timestamp_seconds {now:.0f}")
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    write_safe(OUT, "\n".join(lines) + "\n")


if __name__ == "__main__":
    main()
