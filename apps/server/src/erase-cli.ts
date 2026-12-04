// Erases the footage and pictures of deleted moments (deleted.ts), run by porchlight-erase.service when the app drops a
// request in <stateDir>/erase/. The app's own unit can't write these folders; this one runs as the same user with them
// writable, and checks every request again before touching anything.
import { loadConfig } from "./config.js";
import { eraseQueued } from "./deleted.js";

const config = loadConfig();
eraseQueued(config.stateDir, {
  recordingsDir: config.recordingsDir,
  detectDir: config.detectDir,
  soundDir: config.soundDir,
  heardDir: config.heardDir,
  cameras: new Set(config.cameras.map((c) => c.id)),
});
