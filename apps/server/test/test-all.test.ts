import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

// scripts/test-all.sh is the only gate before a push (any branch) or a deploy: there is no CI on GitHub (2026-11-30:
// Actions needs a paid plan on this private repo). So it must run every Python suite in the repo and every check CI
// used to run (TEST-7). scripts/ isn't in the public export, so this only runs in the private repo.
const ROOT = path.join(import.meta.dirname, "../../..");
const SCRIPT = path.join(ROOT, "scripts/test-all.sh");

/** The script's Python suites as test file paths from the repo root, from its `py <dir> <args>` lines. */
export function scriptPythonFiles(script: string): string[] {
  return [...script.matchAll(/^\s*py (\S+) (.+)$/gm)]
    .flatMap((m) => m[2].split(/\s+/).filter((a) => a.endsWith(".py")).map((f) => path.posix.join(m[1], f)))
    .sort();
}

// CLAUDE.md never leaves the private repo (scripts/export-public.sh), so it marks this repo, whatever else is missing.
describe.skipIf(!existsSync(path.join(ROOT, "CLAUDE.md")))("the private repo", () => {
  it("has every private file the tests read, so none of them skips here unnoticed", () => {
    // without these, deploy-scripts, units, go2rtc-config, metrics, camerasetup's real-config runs, the heard service's
    // unit checks and this file's own checks skip, as they do in the public export
    for (const f of [
      "scripts/test-all.sh", "deploy/porchlight/install.sh", "deploy/go2rtc/go2rtc.yaml", "deploy/heard/porchlight-heard.service",
      "deploy/monitoring/alerts-porchlight.yml", "config/porchlight.json",
    ])
      expect(existsSync(path.join(ROOT, f)), f).toBe(true);
  });
});

describe.skipIf(!existsSync(SCRIPT))("scripts/test-all.sh", () => {
  // Read in beforeAll: a skipped suite still runs this body, and the exported tree has no scripts/.
  let script = "";
  beforeAll(() => {
    script = readFileSync(SCRIPT, "utf8");
  });

  it("runs every test_*.py in the repo", () => {
    // A walk, not git ls-files: the reference install's /opt/porchlight has no git (install.sh runs npm test there).
    const tracked = (readdirSync(ROOT, { recursive: true }) as string[])
      .map((f) => f.split(path.sep).join("/"))
      .filter((f) => /(^|\/)test_[^/]*\.py$/.test(f) && !/(^|\/)(\.[^/]*|node_modules|eval|__pycache__)\//.test(f))
      .sort();
    expect(tracked.length).toBeGreaterThanOrEqual(13);
    expect(scriptPythonFiles(script)).toEqual(tracked);
  });

  it("runs every check the GitHub CI ran", () => {
    for (const cmd of [
      "npm audit --audit-level=high",
      "npm run typecheck",
      "npm run build",
      "npm test",
      "pip-audit",
      "promtool check rules alerts-porchlight.yml",
      "promtool test rules alerts-porchlight.test.yml",
    ]) {
      expect(script, cmd).toContain(cmd);
    }
    expect(script).toMatch(/^REQS=\(services\/detect\/requirements\.txt services\/search\/requirements\.txt\)$/m);
  });

  it("runs the smoke / CO replay gate (never a detector that misses an alarm main catches)", () => {
    expect(script).toMatch(/^\s*run "[^"]+" "\$PY" -I eval\/smoke_co_replay\.py eval\/sound_core_main\.py services\/sound\/sound_core\.py --gate$/m);
  });

  it("is the gate: no GitHub Actions workflows to bill the account", () => {
    const dir = path.join(ROOT, ".github/workflows");
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  });

  it("reads suites the way the script writes them", () => {
    const s = ["  py services/a -m unittest -q t.py u.py", "  py . services/b/t.py", "  run x y"].join("\n");
    expect(scriptPythonFiles(s)).toEqual(["services/a/t.py", "services/a/u.py", "services/b/t.py"]);
  });
});
