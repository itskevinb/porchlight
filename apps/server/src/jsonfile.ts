import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import path from "node:path";

/**
 * The app's small JSON state files (verdicts, reviewed, deliveries, deleted).
 *
 * loadJson: undefined for a missing file. A file that doesn't parse (a power cut mid-write) is moved aside as
 * `<file>.corrupt-<time>` and reads as missing, with a loud log line, unless `corrupt: "throw"`: before, it stopped the
 * whole app from starting, and every alert path with it (CORE-14). Any other error (EACCES, EIO) still throws.
 */
export function loadJson<T>(file: string, o: { corrupt?: "aside" | "throw"; log?: (msg: string) => void } = {}): T | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    if (o.corrupt === "throw") throw err;
    const aside = `${file}.corrupt-${Math.floor(Date.now() / 1000)}`;
    renameSync(file, aside);
    (o.log ?? console.error)(`STATE FILE DAMAGED: ${file} didn't parse; moved to ${aside}, starting empty`);
    return undefined;
  }
}

/** Write through a .tmp, flushed to disk before the rename, so a crash leaves the old file or the new one whole. */
export function saveJson(file: string, data: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, JSON.stringify(data));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}
