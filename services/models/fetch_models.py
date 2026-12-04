#!/usr/bin/env python3
"""Download the detector and search models listed in manifest.json, checking every file's size and sha256.

    python3 fetch_models.py [models_dir]          (default: $PORCHLIGHT_MODELS_DIR or /models)
    python3 fetch_models.py --wait detect|search  block until that service's files are there (container start)

From $PORCHLIGHT_MODELS_URL (an https:// folder URL, or file:// for a folder this process can read; default: the release tagged with the manifest's version, so an image always asks for its own models). Files already present with the right checksum are kept,
so this is safe to run on every start. A file only appears under its real name once it has been verified.
"""
import hashlib
import json
import os
import re
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
# The release of the project's repo that carries the files in manifest.json (scripts/build-model-assets.sh makes them).
# Its tag is the manifest's "version", so a newer image asks for its own models and never an older release's.
# A manifest name is a plain file name: it is joined onto the models folder and the download URL.
PLAIN_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


class _HttpsOnly(urllib.request.HTTPRedirectHandler):
    """A download may only be redirected to another https address (a release's assets are served from a CDN)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not newurl.lower().startswith("https://"):
            raise RuntimeError(f"redirected to a non-https address, not followed ({newurl.split('?')[0]})")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


OPENER = urllib.request.build_opener(_HttpsOnly)


def check_base_url(base_url: str) -> None:
    """https only; file:// is for a local folder of built assets (tests, air-gapped installs)."""
    if not base_url.lower().startswith(("https://", "file://")):
        raise RuntimeError(f"PORCHLIGHT_MODELS_URL must be an https:// (or file://) address, not {base_url.split('://')[0]}://")


REPO = "github.com/itskevinb/porchlight"


def default_url(manifest: dict) -> str:
    """The release whose tag is the manifest's version: the image that carries the manifest also knows where its files are."""
    return f"https://{REPO}/releases/download/{manifest['version']}"


def sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def ok(path: str, entry: dict) -> bool:
    return os.path.isfile(path) and os.path.getsize(path) == entry["size"] and sha256(path) == entry["sha256"]


def missing(models_dir: str, manifest: dict, only: str | None = None) -> list:
    """Names of files that aren't there yet (size only: cheap enough to call before every start)."""
    return [e["name"] for e in manifest["files"] if (only is None or e["for"] == only)
            and not (os.path.isfile(os.path.join(models_dir, e["name"])) and os.path.getsize(os.path.join(models_dir, e["name"])) == e["size"])]


def fetch(models_dir: str, base_url: str, manifest: dict, log=print) -> int:
    """Returns the number of files downloaded. Raises on a bad checksum or a failed download."""
    check_base_url(base_url)
    for e in manifest["files"]:
        if not PLAIN_NAME.match(e["name"]) or ".." in e["name"]:
            raise RuntimeError(f"manifest name {e['name']!r} isn't a plain file name")
    os.makedirs(models_dir, exist_ok=True)
    got = 0
    for e in manifest["files"]:
        dest = os.path.join(models_dir, e["name"])
        if ok(dest, e):
            continue
        url = base_url.rstrip("/") + "/" + e["name"]
        tmp = dest + ".part"
        log(f"downloading {e['name']} ({e['size'] / 1e6:.0f} MB)")
        try:  # never more than the manifest's size, and no .part left behind on a failed read (REC-12)
            with OPENER.open(url, timeout=60) as r, open(tmp, "wb") as f:
                n = 0
                while block := r.read(1 << 20):
                    n += len(block)
                    if n > e["size"]:
                        raise RuntimeError(f"{e['name']}: bigger than the manifest's {e['size']} bytes, not used (from {url})")
                    f.write(block)
        except BaseException:
            if os.path.exists(tmp):
                os.remove(tmp)
            raise
        if not ok(tmp, e):
            os.remove(tmp)
            raise RuntimeError(f"{e['name']}: checksum mismatch, not used (download from {url})")
        os.replace(tmp, dest)
        got += 1
    return got


def wait_for(models_dir: str, manifest: dict, service: str, sleep=time.sleep, log=print) -> None:
    told = False
    good = set()  # verified once (size and sha256), not hashed again on every poll
    while True:
        gone = []
        for e in manifest["files"]:
            if e["for"] != service or e["name"] in good:
                continue
            if ok(os.path.join(models_dir, e["name"]), e):
                good.add(e["name"])
            else:
                gone.append(e["name"])
        if not gone:
            return
        if not told:
            log(f"{service}: waiting for model files in {models_dir}: {', '.join(gone)} "
                "(missing, or not the files this version expects; the `models` service downloads them, see docker/README.md)")
            told = True
        sleep(15)


def main() -> int:
    with open(os.path.join(HERE, "manifest.json")) as f:
        manifest = json.load(f)
    if len(sys.argv) > 2 and sys.argv[1] == "--wait":
        wait_for(os.environ.get("PORCHLIGHT_MODELS_DIR", "/models"), manifest, sys.argv[2])
        return 0
    models_dir = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("PORCHLIGHT_MODELS_DIR", "/models")
    if not missing(models_dir, manifest) and all(ok(os.path.join(models_dir, e["name"]), e) for e in manifest["files"]):
        print(f"models {manifest['version']}: all present and verified")
        return 0
    base = os.environ.get("PORCHLIGHT_MODELS_URL") or default_url(manifest)
    try:
        n = fetch(models_dir, base, manifest)
    except Exception as e:  # noqa: BLE001 - say what failed, plainly
        print(f"model download failed: {e}")
        return 1
    print(f"models {manifest['version']}: {n} downloaded, all verified")
    return 0


if __name__ == "__main__":
    sys.exit(main())
