// Root side of "add a camera in the app" (camerasetup.ts): validates the app's files again and writes the real ones.
// Used by apply-cli.ts (a systemd install: run as root by its apply script) and by the app itself in a container install
// (index.ts, PORCHLIGHT_APPLY=inline), where there is no root/app split and no systemd.
//
// The state dir belongs to the app user, so anything in it may be a symlink the app planted (DEPLOY-1/2): root never
// follows one there. Writes go to a fresh .tmp opened O_EXCL|O_NOFOLLOW and renamed over the target (a rename replaces
// a symlink, it doesn't write through it); the app's files are read only when they are regular files, and a file that
// doesn't parse is named, never quoted (V8's JSON error quotes short inputs whole: a camera password, say).
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { AddedFile, checkHosts, go2rtcYaml, ID, merge, yamlHosts, yamlStreams, type ApplyStatus } from "./camerasetup.js";
import { parseConfig } from "./config.js";

export interface ApplyPaths {
  base: string; // the hand-written config (repo copy on the reference install)
  baseGo2rtc: string; // go2rtc streams from the base install (names added cameras may not take)
  state: string; // the app's state dir: cameras.json, camera-secrets/, apply-status.json
  config: string; // merged config, read by the app, detector and recorder
  go2rtc: string; // go2rtc streams of the added cameras
  creds: string; // logins, one file each
  credPrefix: string; // "" with systemd (LoadCredential=CAM:<dir> adds CAM_), "CAM_" when go2rtc reads the dir itself
}

/** Paths from PORCHLIGHT_APPLY_* env vars, defaulting to the reference install's layout. */
export function applyPathsFromEnv(env = process.env): ApplyPaths {
  const e = (k: string, d: string) => env[`PORCHLIGHT_APPLY_${k}`] ?? d;
  return {
    base: e("BASE", "/etc/porchlight/porchlight.base.json"),
    baseGo2rtc: e("BASE_GO2RTC", "/etc/porchlight/go2rtc.yaml"),
    state: e("STATE", "/var/lib/porchlight"),
    config: e("CONFIG", "/etc/porchlight/porchlight.json"),
    go2rtc: e("GO2RTC", "/etc/porchlight/go2rtc-cameras.yaml"),
    creds: e("CREDS", "/etc/porchlight/credentials/cameras"),
    credPrefix: e("CRED_PREFIX", ""),
  };
}

const isFile = (p: string) => {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
};

/** Write only when different; true if it changed. Never writes through a symlink at `file` or `file.tmp`. */
export function put(file: string, body: string, mode: number): boolean {
  if (isFile(file) && readFileSync(file, "utf8") === body) return false;
  const tmp = `${file}.tmp`;
  rmSync(tmp, { force: true }); // a planted link goes, not its target
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    fchmodSync(fd, mode);
    writeSync(fd, body);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  return true;
}

/** An app-written file: a regular file with one link, owned by `uid` when given; its text. Errors name it, never quote it. */
function readAppFile(file: string, label: string, uid?: number): string {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    throw new Error(`${label} can't be read (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new Error(`${label} isn't a plain file`);
    if (uid !== undefined && st.uid !== uid) throw new Error(`${label} has the wrong owner`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} isn't valid JSON`);
  }
}

/** Validate cameras.json again and write config, go2rtc streams and logins. Only files that differ are rewritten. */
export function applyFiles(P: ApplyPaths): { revision: number; changed: string[] } {
  const camerasFile = path.join(P.state, "cameras.json");
  // lstat, not exists: a dangling link must refuse, not read as "no cameras" (which would remove them all)
  const appUid = lstatOrNull(P.state)?.uid;
  const raw = lstatOrNull(camerasFile) ? parseJson(readAppFile(camerasFile, "cameras.json", appUid), "cameras.json") : { revision: 0, cameras: [] };
  const added = AddedFile.parse(raw);
  // A fresh container install may have no hand-written config or go2rtc file at all.
  const baseText = existsSync(P.base) ? readFileSync(P.base, "utf8") : "{}\n";
  const base = { cameras: [], ...(parseJson(baseText, P.base) as object) };
  const baseYaml = existsSync(P.baseGo2rtc) ? readFileSync(P.baseGo2rtc, "utf8") : "";
  const merged = merge(base, added.cameras, yamlStreams(baseYaml), added.edits);
  checkHosts(added.cameras, yamlHosts(baseYaml)); // rule 1: never a second client on a camera go2rtc reads
  parseConfig(merged); // the same schema the app, detector and recorder rely on
  const changed: string[] = [];

  // Logins: <id>_user / <id>_pass, percent-encoded so any character is safe inside the URL go2rtc builds.
  mkdirSync(P.creds, { recursive: true, mode: 0o700 });
  chmodSync(P.creds, 0o700);
  const ids = new Set(added.cameras.map((a) => a.id));
  const spool = path.join(P.state, "camera-secrets");
  const dir = lstatOrNull(spool);
  if (dir && !dir.isDirectory()) throw new Error("camera-secrets isn't a folder"); // a link to one: root would empty its target
  // Only <id>.json names; each one's inode is noted so a folder swapped meanwhile isn't emptied in its place.
  const spooled = dir ? readdirSync(spool).filter((f) => f.endsWith(".json") && ID.test(f.slice(0, -5))) : [];
  const seen = new Map<string, number>();
  for (const f of spooled) {
    const id = f.slice(0, -5);
    const file = path.join(spool, f);
    const st = lstatOrNull(file);
    if (st) seen.set(f, st.ino);
    if (!ids.has(id)) continue;
    const l = parseJson(readAppFile(file, `camera-secrets/${f}`, appUid), `camera-secrets/${f}`) as { user?: unknown; password?: unknown };
    const user = typeof l.user === "string" ? l.user : "";
    const set = (name: string, v: string) => {
      const file = path.join(P.creds, `${P.credPrefix}${id}_${name}`);
      if (v) {
        if (put(file, encodeURIComponent(v), 0o600)) changed.push(`login:${id}`);
      } else if (existsSync(file)) {
        rmSync(file);
        changed.push(`login:${id}`);
      }
    };
    set("user", user);
    if (l.password !== null) set("pass", user && typeof l.password === "string" ? l.password : ""); // null = keep
  }
  // Logins of removed cameras go; so does every spooled file (it has been used or belongs to no camera).
  for (const f of readdirSync(P.creds)) {
    if (!f.startsWith(P.credPrefix)) continue;
    const id = f.slice(P.credPrefix.length).replace(/_(user|pass)$/, "");
    if (!ids.has(id)) {
      rmSync(path.join(P.creds, f));
      changed.push(`login:${id}`);
    }
  }
  for (const [f, ino] of seen) {
    const file = path.join(spool, f);
    if (lstatOrNull(spool)?.isDirectory() && lstatOrNull(file)?.ino === ino) rmSync(file, { force: true });
  }

  const logins = Object.fromEntries(
    added.cameras.map((a) => [a.id, { user: existsSync(path.join(P.creds, `${P.credPrefix}${a.id}_user`)), pass: existsSync(path.join(P.creds, `${P.credPrefix}${a.id}_pass`)) }]),
  );
  if (put(P.go2rtc, go2rtcYaml(added.cameras, logins), 0o644)) changed.push("go2rtc");
  // No added cameras: the repo's file as is (byte for byte, so nothing downstream sees a change)
  const asIs = !added.cameras.length && !Object.keys(added.edits).length;
  if (put(P.config, asIs ? baseText : JSON.stringify(merged, null, 1) + "\n", 0o644)) changed.push("config");
  return { revision: added.revision, changed: [...new Set(changed)] };
}

function lstatOrNull(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

/** cameras.json's revision, read the safe way; 0 when there is none or it can't be read (apply.sh compares runs). */
export function revision(P: ApplyPaths): number {
  try {
    const file = path.join(P.state, "cameras.json");
    const r = (parseJson(readAppFile(file, "cameras.json", lstatOrNull(P.state)?.uid), "cameras.json") as { revision?: unknown }).revision;
    return typeof r === "number" ? r : 0;
  } catch {
    return 0;
  }
}

/** One env file per recorded camera of the merged config, for porchlight-record@<camera> (STREAM, DIR), into `dir`. */
export function writeRecorderEnvs(P: ApplyPaths, dir: string) {
  const c = JSON.parse(readFileSync(P.config, "utf8")) as { recordingsDir?: string; cameras: { id: string; record?: { stream: string } }[] };
  const rec = c.recordingsDir || "/media/porchlight/recordings";
  for (const cam of c.cameras) if (cam.record) writeFileSync(path.join(dir, `${cam.id}.env`), `STREAM=${cam.record.stream}\nDIR=${rec}/${cam.id}\n`);
}

/** What the detector reads of the merged config (cameras with detect), for its fingerprint: an address change doesn't restart it. */
export function detectCameras(P: ApplyPaths): string {
  const c = JSON.parse(readFileSync(P.config, "utf8")) as { cameras: { detect?: unknown }[] };
  return JSON.stringify(c.cameras.filter((x) => x.detect));
}

export function writeStatus(P: ApplyPaths, args: string[]) {
  const [revision, result, message, ...restarted] = args;
  const s: ApplyStatus = { revision: Number(revision) || 0, ok: result === "ok", at: Math.floor(Date.now() / 1000), restarted: restarted.filter(Boolean) };
  if (result !== "ok") s.error = (message || "apply failed").slice(0, 500);
  const file = path.join(P.state, "apply-status.json");
  put(file, JSON.stringify(s) + "\n", 0o644);
}
