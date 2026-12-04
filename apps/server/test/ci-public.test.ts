import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { scriptPythonFiles } from "./test-all.test.js";

// The public repo's CI lives at public/workflows/ci.yml, never under .github/ here: Actions needs a paid plan on the
// private repo, so nothing may be active there. scripts/export-public.sh installs it as .github/workflows/ci.yml in
// the public tree. Neither the script nor the template are in the public export, so this only runs in the private repo.
const ROOT = path.join(import.meta.dirname, "../../..");
const EXPORT = path.join(ROOT, "scripts/export-public.sh");
const TEMPLATE = path.join(ROOT, "public/workflows/ci.yml");
const SCRIPT = path.join(ROOT, "scripts/test-all.sh");

/** The export needs `git ls-files`. A deployed /opt/porchlight on the reference install is a git archive with scripts/ and public/ but no .git, and
 * install.sh runs npm test there, so the export test must skip on such a tree. */
export function canExport(root: string): boolean {
  return existsSync(path.join(root, "scripts/export-public.sh")) && existsSync(path.join(root, "public/workflows/ci.yml")) && existsSync(path.join(root, ".git"));
}

describe("canExport", () => {
  it("is false for a tree with scripts/ and public/ but no .git (a deployed archive)", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-noGit-"));
    try {
      mkdirSync(path.join(dir, "scripts"));
      mkdirSync(path.join(dir, "public/workflows"), { recursive: true });
      writeFileSync(path.join(dir, "scripts/export-public.sh"), "");
      writeFileSync(path.join(dir, "public/workflows/ci.yml"), "");
      expect(canExport(dir)).toBe(false);
      mkdirSync(path.join(dir, ".git"));
      expect(canExport(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!canExport(ROOT))("public CI template", () => {
  // Read in beforeAll, not here: a skipped suite still runs this body, and the exported tree has no public/.
  let ci = "";
  beforeAll(() => {
    ci = readFileSync(TEMPLATE, "utf8");
  });

  it("builds images whose npm test runs only on the native platform (arm64 under QEMU timed out, v0.1.0)", () => {
    const docker = readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
    expect(docker).toMatch(/if \[ "\$TARGETARCH" = "\$BUILDARCH" \]; then npm test;/);
    expect(docker).not.toMatch(/&& npm test &&/);
    expect(ci).toContain("linux/amd64,linux/arm64"); // the multi-arch build this guards
  });

  it("is not an active workflow in this repo", () => {
    const dir = path.join(ROOT, ".github/workflows");
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  });

  it("is installed by the export as .github/workflows/ci.yml", () => {
    const out = mkdtempSync(path.join(os.tmpdir(), "porchlight-export-"));
    try {
      // The scrub may refuse the export (that's its own check); the files are copied before it runs.
      spawnSync("bash", [EXPORT, path.join(out, "tree")], { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
      expect(readFileSync(path.join(out, "tree/.github/workflows/ci.yml"), "utf8")).toBe(ci);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 150_000);

  it("passes the export's scrub for private names", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-scrub-"));
    try {
      mkdirSync(path.join(dir, ".github/workflows"), { recursive: true });
      writeFileSync(path.join(dir, ".github/workflows/ci.yml"), ci);
      const r = spawnSync("bash", [EXPORT, "--scrub", dir], { cwd: ROOT, encoding: "utf8" });
      expect(r.stdout + r.stderr).toBe("");
      expect(r.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tests on pull requests and pushes, and builds the multi-arch image to GHCR on v* tags only", () => {
    expect(ci).toMatch(/^on:\n {2}push:\n {4}branches: \[main\]\n {4}tags: \["v\*"\]\n {2}pull_request:\n {2}workflow_dispatch:/m);
    expect(ci).toContain("if: startsWith(github.ref, 'refs/tags/v')");
    expect(ci).toContain("platforms: linux/amd64,linux/arm64");
    expect(ci).toContain("registry: ghcr.io");
    expect(ci).toContain('image="ghcr.io/${OWNER,,}/porchlight"');
    expect(ci).toContain("tags: ${{ steps.tags.outputs.tags }}");
    expect(ci).toMatch(/needs: test/);
  });

  it("builds the image with its tag and exact source tree, which the app links as its source (AGPL-3.0 section 13)", () => {
    expect(ci).toContain("build-args: |\n            PORCHLIGHT_VERSION=${{ github.ref_name }}\n            PORCHLIGHT_SOURCE_URL=${{ github.server_url }}/${{ github.repository }}/tree/${{ github.sha }}\n");
  });

  /** The text of one job under `jobs:` (two-space indented key). */
  const job = (name: string) => new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\S|(?![\\s\\S]))`, "m").exec(ci)?.[1] ?? "";

  it("pins every action to a full commit SHA", () => {
    const uses = [...ci.matchAll(/^\s*- uses: (\S+)/gm)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThanOrEqual(8);
    for (const u of uses) expect(u, u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  it("never runs fork code with secrets: no pull_request_target or workflow_run", () => {
    expect(ci).not.toMatch(/pull_request_target|workflow_run/);
  });

  it("gives each job least privilege and a timeout", () => {
    expect(ci).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(job("test")).toMatch(/permissions:\n {6}contents: read\n/);
    expect(job("test")).not.toMatch(/write/);
    // Only the image job can write packages, and only on a tag.
    expect(job("image")).toMatch(/permissions:\n {6}contents: read\n {6}packages: write\n/);
    expect(job("image")).not.toMatch(/(contents|id-token|actions|pull-requests): write/);
    for (const name of ["test", "image"]) expect(job(name), name).toMatch(/^ {4}timeout-minutes: \d+$/m);
    expect(ci.match(/^ {4}timeout-minutes:/gm)).toHaveLength(2);
  });

  it("moves :latest only for the newest stable semver tag, with a bounded build cache", () => {
    expect(ci).toContain("fetch-depth: 0");
    expect(ci).toContain("sort -V | tail -n1");
    expect(ci).toContain('if [ "$TAG" = "$newest" ]; then');
    expect(ci).not.toMatch(/porchlight:latest/);
    expect(ci).toMatch(/cache-to: type=gha,scope=\S+,mode=min/);
    expect(ci).toMatch(/cache-from: type=gha,scope=\S+/);
  });

  it("runs the checks scripts/test-all.sh runs", () => {
    for (const cmd of [
      "npm audit --audit-level=high",
      "npm run typecheck",
      "npm run build",
      "npm test",
      "pip-audit -r services/detect/requirements.txt -r services/search/requirements.txt",
      "promtool check rules alerts-porchlight.yml",
      "promtool test rules alerts-porchlight.test.yml",
    ]) {
      expect(ci, cmd).toContain(cmd);
    }
    expect(ci).toMatch(/npm test\n\s+env: \{ CI: "1" \}/);
    // Every Python suite the script runs, from the same directory with the same files (deploy/ ones are guarded).
    const suites = scriptPythonFiles(readFileSync(SCRIPT, "utf8"));
    const inCi = [...ci.matchAll(/^\s*- run: (?:cd (\S+) && )?(?:python -m unittest -q|python) (.+)$/gm)]
      .flatMap((m) => m[2].split(/\s+/).filter((a) => a.endsWith(".py")).map((f) => (m[1] ? path.posix.join(m[1], f) : f)))
      .sort();
    expect(inCi).toEqual(suites);
  });
});
