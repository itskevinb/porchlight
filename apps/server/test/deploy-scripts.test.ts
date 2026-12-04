import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The root scripts on the reference install (deploy/porchlight): what runs before a restart, and where root writes.
const DIR = path.join(import.meta.dirname, "../../../deploy/porchlight");
const read = (f: string) => readFileSync(path.join(DIR, f), "utf8");
// deploy/ stays private (scripts/export-public.sh): in the public tree these are skipped (test-all.test.ts checks
// they run here).
const PRIVATE = existsSync(DIR);
const code = (text: string) => text.split("\n").map((l) => l.replace(/^\s*#.*$/, ""));

describe.skipIf(!PRIVATE)("install.sh", () => {
  it("runs every test suite before it installs a unit or restarts anything (DEPLOY-5)", () => {
    const lines = code(read("install.sh"));
    const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
    const lastTest = lines.reduce((n, l, i) => (/npm test|unittest|test_[a-z_]+\.py|openvino_check\.py/.test(l) ? i : n), -1);
    const firstChange = at(/systemctl (restart|start|enable)|apply\.sh|install -m \d+ (deploy|services)\//);
    expect(lastTest).toBeGreaterThan(0);
    expect(firstChange).toBeGreaterThan(0);
    expect(lastTest, `test at line ${lastTest + 1} runs after a change at line ${firstChange + 1}`).toBeLessThan(firstChange);
    for (const suite of ["npm test", "test_upkeep.py", "test_detect_core.py", "test_openvino_check.py", "test_search.py", "test_faces.py", "test_sound_core.py", "test_sound_service.py", "test_sound_classes.py", "test_heard_service.py", "test_aim_core.py", "test_aim_service.py"])
      expect(lines.some((l) => l.includes(suite)), suite).toBe(true);
  });
});

describe.skipIf(!PRIVATE)("root never writes into the app's folder by redirect (DEPLOY-1)", () => {
  it.each(["install.sh", "apply.sh", "fp.sh"])("%s", (f) => {
    // /var/lib/porchlight belongs to the app user: a redirect there follows any link it planted
    for (const l of code(read(f))) expect(l).not.toMatch(/>\s*"?(\/var\/lib\/porchlight\/|\$STATE\/|\$OLD_FPDIR)/);
  });
});

describe.skipIf(!PRIVATE)("porchlight-apply.service", () => {
  it("is sandboxed to what apply.sh writes", () => {
    const unit = read("porchlight-apply.service");
    expect(unit).toMatch(/^ProtectSystem=strict$/m);
    expect(unit).toMatch(/^NoNewPrivileges=yes$/m);
    expect(unit).toMatch(/^ReadWritePaths=\/etc\/porchlight \/var\/lib\/porchlight$/m);
    expect(unit).toMatch(/^StateDirectory=porchlight-apply$/m);
  });
});

describe.skipIf(!PRIVATE)("fp.sh", () => {
  const run = (fpdir: string, old: string, script: string) =>
    execFileSync("bash", ["-c", `. "${path.join(DIR, "fp.sh")}"; ${script}`], { env: { ...process.env, PORCHLIGHT_FPDIR: fpdir, PORCHLIGHT_OLD_FPDIR: old }, encoding: "utf8" });

  it("moves the old fingerprints over once, so the first deploy after the move restarts nothing", () => {
    const d = mkdtempSync(path.join(tmpdir(), "porchlight-fp-"));
    const old = path.join(d, "state");
    const fpdir = path.join(d, "apply");
    mkdirSync(old);
    const md5 = "0123456789abcdef0123456789abcdef  -";
    writeFileSync(path.join(old, "go2rtc.fp"), `${md5}\n`);
    writeFileSync(path.join(old, "detect.fp"), "not a fingerprint\n"); // dropped: a restart, never a copy of the text
    const secret = path.join(d, "secret");
    writeFileSync(secret, `${md5}\n`);
    symlinkSync(secret, path.join(old, "search.fp")); // a planted link is never read
    expect(run(fpdir, old, "fp_init; for n in go2rtc detect search sound; do echo \"$n=$(saved $n)\"; done")).toBe(`go2rtc=${md5}\ndetect=\nsearch=\nsound=\n`);
    for (const n of ["go2rtc", "detect", "search"]) expect(existsSync(path.join(old, `${n}.fp`)), n).toBe(false);
    expect(readFileSync(secret, "utf8")).toBe(`${md5}\n`);
    // later runs keep the new copy; save replaces it
    writeFileSync(path.join(old, "go2rtc.fp"), "ffffffffffffffffffffffffffffffff  -\n");
    expect(run(fpdir, old, 'fp_init; save detect "x  -"; saved go2rtc; saved detect')).toBe(`${md5}\nx  -\n`);
  });
});
