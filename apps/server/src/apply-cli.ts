// CLI for apply.ts, run as root by a systemd install's apply script.
//
//   node dist/apply-cli.js files    write the merged config, go2rtc's streams and the login credentials; prints
//                                   {"revision": n, "changed": [...]} (a file is only rewritten when it differs)
//   node dist/apply-cli.js status <revision> ok|fail [message] [restarted...]
//   node dist/apply-cli.js revision          cameras.json's revision (0 when none)
//   node dist/apply-cli.js record-env <dir>  one <camera>.env per recorded camera of the merged config, into <dir>
//   node dist/apply-cli.js detect-cameras    the merged config's cameras with detection (the detector's fingerprint)
//
// Paths can be moved with env vars for tests (PORCHLIGHT_APPLY_*).
import { applyFiles, applyPathsFromEnv, detectCameras, revision, writeRecorderEnvs, writeStatus } from "./apply.js";

const P = applyPathsFromEnv();
const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === "files") console.log(JSON.stringify(applyFiles(P)));
  else if (cmd === "status") writeStatus(P, rest);
  else if (cmd === "revision") console.log(revision(P));
  else if (cmd === "record-env" && rest[0]) writeRecorderEnvs(P, rest[0]);
  else if (cmd === "detect-cameras") console.log(detectCameras(P));
  else {
    console.error("usage: apply-cli.js files | status <revision> ok|fail [message] [restarted...] | revision | record-env <dir> | detect-cameras");
    process.exit(2);
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
