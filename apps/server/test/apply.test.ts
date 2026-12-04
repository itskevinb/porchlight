import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyPathsFromEnv, detectCameras, revision, writeRecorderEnvs } from "../src/apply.js";

// What apply.sh used to do with inline node -e snippets, now apply-cli subcommands. The output must stay byte for byte
// what the snippets printed: the detector's fingerprint includes it, and a change would restart the detector.
function paths() {
  const d = mkdtempSync(path.join(os.tmpdir(), "porchlight-apply-"));
  mkdirSync(path.join(d, "state"));
  const P = { ...applyPathsFromEnv({}), state: path.join(d, "state"), config: path.join(d, "porchlight.json") };
  return { d, P };
}
const config = {
  recordingsDir: "/srv/rec",
  cameras: [
    { id: "back_yard", record: { stream: "yard_sub" }, detect: { stream: "yard_sub" } },
    { id: "kitchen", record: { stream: "k" } },
    { id: "porch", detect: { stream: "p" } },
  ],
};

describe("apply-cli helpers", () => {
  it("writes one env file per recorded camera", () => {
    const { d, P } = paths();
    writeFileSync(P.config, JSON.stringify(config));
    const out = path.join(d, "next");
    mkdirSync(out);
    writeRecorderEnvs(P, out);
    expect(readdirSync(out).sort()).toEqual(["back_yard.env", "kitchen.env"]);
    expect(readFileSync(path.join(out, "kitchen.env"), "utf8")).toBe("STREAM=k\nDIR=/srv/rec/kitchen\n");
    writeFileSync(P.config, JSON.stringify({ cameras: [{ id: "x", record: { stream: "s" } }] }));
    writeRecorderEnvs(P, out);
    expect(readFileSync(path.join(out, "x.env"), "utf8")).toBe("STREAM=s\nDIR=/media/porchlight/recordings/x\n");
  });

  it("prints the detector's cameras exactly as the old snippet did", () => {
    const { P } = paths();
    writeFileSync(P.config, JSON.stringify(config, null, 1));
    const old = JSON.stringify((JSON.parse(readFileSync(P.config, "utf8")) as typeof config).cameras.filter((x) => "detect" in x && x.detect));
    expect(detectCameras(P)).toBe(old);
  });

  it("reads the revision, 0 when there is none, never through a link", () => {
    const { d, P } = paths();
    expect(revision(P)).toBe(0);
    writeFileSync(path.join(P.state, "cameras.json"), JSON.stringify({ revision: 7, cameras: [] }));
    expect(revision(P)).toBe(7);
    const other = path.join(d, "other.json");
    writeFileSync(other, JSON.stringify({ revision: 9 }));
    const s2 = path.join(d, "s2");
    mkdirSync(s2);
    symlinkSync(other, path.join(s2, "cameras.json"));
    expect(revision({ ...P, state: s2 })).toBe(0);
  });
});
