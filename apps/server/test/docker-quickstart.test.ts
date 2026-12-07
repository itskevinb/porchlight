import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The README's quick start, as a stranger on an Intel PC follows it (public review 2026-12-02, findings 3.1 to 3.4).
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const live = (text: string) => text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
// The private repo keeps the public README as README.public.md; the export renames it README.md.
const readme = read(existsSync(path.join(root, "README.public.md")) ? "README.public.md" : "README.md");
const docker = read("docker/README.md");
const compose = live(read("docker/compose.yml"));
const env = read("docker/.env.example");

describe("3.1: the install steps work as pasted", () => {
  it("the models need no hand copying: the release is the default", () => {
    for (const doc of [readme, docker]) {
      expect(doc).not.toMatch(/empty until|until then copy|once `PORCHLIGHT_MODELS_URL` is set/);
      expect(doc).toContain("models-1");
    }
    const manifest = JSON.parse(read("services/models/manifest.json"));
    expect(manifest.version).toBe("models-1");
    expect(read("services/models/fetch_models.py")).toMatch(/os\.environ\.get\("PORCHLIGHT_MODELS_URL"\) or default_url\(manifest\)/);
  });

  it("the setup-code step waits for the app instead of racing it", () => {
    for (const doc of [readme, docker]) {
      const block = doc.slice(doc.indexOf("```sh"), doc.indexOf("```", doc.indexOf("```sh") + 5));
      // a bounded wait (100 tries, 3 s apart), then a hint instead of silence when the line never came
      expect(block).toContain('for i in $(seq 100); do docker compose logs app | grep "FIRST RUN" && break; sleep 3; done');
      expect(block).toMatch(/grep -q "FIRST RUN" \|\| echo "[^"]*docker compose logs app"/);
      expect(block).not.toMatch(/^docker compose logs app \| grep "FIRST RUN"\s*(#.*)?$/m);
      expect(block).not.toMatch(/^until /m);
    }
  });
});

describe("3.2: the starter config has no placeholder invite address", () => {
  it("docker/porchlight.json fixes no time zone: the app's comes from TZ in .env (PR 85 secondary review)", () => {
    expect(JSON.parse(read("docker/porchlight.json")).ask?.timeZone).toBeUndefined();
    expect(read("docker/compose.yml")).toMatch(/TZ: \$\{TZ:-UTC\}/);
  });

  it("docker/porchlight.json sets no auth.publicUrl (invite links use the admin's own address)", () => {
    expect(JSON.parse(read("docker/porchlight.json")).auth.publicUrl).toBeUndefined();
  });

  it("nor notify.publicUrl: alerts stay on (the block is there) with links relative to the phone's own address", () => {
    const starter = JSON.parse(read("docker/porchlight.json"));
    expect(starter.notify).toBeDefined();
    expect(starter.notify.publicUrl).toBeUndefined();
    expect(read("apps/server/src/index.ts")).toContain("const notifyUrl = config.notify?.publicUrl ?? config.auth?.publicUrl;");
  });
});

describe("3.3: the GPU needs no group id looked up", () => {
  it("compose has no group_add by name or RENDER_GID; uncommenting devices is enough", () => {
    expect(read("docker/compose.yml")).not.toMatch(/group_add|RENDER_GID/);
    expect(env).not.toContain("RENDER_GID");
    expect(read("docker/compose.yml")).toContain('# devices: ["/dev/dri:/dev/dri"]');
    expect(read("docker/entrypoint.sh")).toContain("sh /opt/porchlight/docker/groups.sh");
    expect(read("docker/entrypoint.sh")).not.toContain("--keep-groups");
    expect(read("Dockerfile")).toMatch(/COPY [^\n]*docker\/groups\.sh[^\n]* docker\//);
  });

  const groups = (dri: string, have: string) => execFileSync("sh", [path.join(root, "docker/groups.sh"), dri, have], { encoding: "utf8" }).trim();

  it("joins whatever group owns the render nodes (not the card nodes'), keeps group_add, never root's group", () => {
    const dri = mkdtempSync(path.join(tmpdir(), "porchlight-dri-"));
    try {
      writeFileSync(path.join(dri, "renderD128"), "");
      const gid = statSync(path.join(dri, "renderD128")).gid;
      const want = [...new Set([gid, 993])].filter((g) => g !== 0).sort((a, b) => a - b).join(",");
      expect(groups(dri, "0 993")).toBe(want);
      // a card node alone (its group is usually video) adds nothing
      rmSync(path.join(dri, "renderD128"));
      writeFileSync(path.join(dri, "card0"), "");
      expect(groups(dri, "0 993")).toBe("993");
    } finally {
      rmSync(dri, { recursive: true, force: true });
    }
  });

  it("no GPU passed in: only the groups compose gave, none at all without them", () => {
    expect(groups("/nonexistent-dri", "0 44")).toBe("44");
    expect(groups("/nonexistent-dri", "0")).toBe("");
  });
});

describe("3.4: WebRTC on the LAN and the off-site key", () => {
  const configs = [...compose.matchAll(/"-config",\s*"([^"]+)"/g)].map((m) => m[1]);

  it("go2rtc gets this machine's LAN address as its WebRTC candidate, overridable by your go2rtc.yaml", () => {
    const inline = configs.find((c) => c.startsWith("{"));
    expect(inline).toBe("{webrtc: {candidates: ['${PORCHLIGHT_LAN_IP:-}:8555']}}");
    expect(configs.indexOf(inline!)).toBeLessThan(configs.indexOf("/config/go2rtc.yaml"));
    expect(compose).toMatch(/"8555:8555\/tcp"/);
    expect(compose).toMatch(/"8555:8555\/udp"/);
    expect(env).toMatch(/^PORCHLIGHT_LAN_IP=$/m);
    expect(docker).toContain("PORCHLIGHT_LAN_IP");
    expect(readme).toContain("PORCHLIGHT_LAN_IP");
  });

  it("the app gets OFFSITE_KEY_ID and OFFSITE_KEY from .env, like the other keys", () => {
    expect(compose).toContain("OFFSITE_KEY_ID: ${OFFSITE_KEY_ID:-}");
    expect(compose).toContain("OFFSITE_KEY: ${OFFSITE_KEY:-}");
    expect(env).toMatch(/^OFFSITE_KEY_ID=$/m);
    expect(env).toMatch(/^OFFSITE_KEY=$/m);
    expect(read("apps/server/src/index.ts")).toMatch(/keyId: credential\("OFFSITE_KEY_ID"\),\s*key: credential\("OFFSITE_KEY"\)/);
  });
});

describe("the image build's own test run has every file the server tests read (PR 71 review)", () => {
  // The Dockerfile's web stage runs npm test with only what it COPYs: a test reading a file outside apps/ that the
  // stage lacks fails the public image build (ENOENT), which the full-tree scripts/test-all.sh never sees.
  const dockerfile = read("Dockerfile");
  const web = dockerfile.slice(dockerfile.indexOf(" AS web"), dockerfile.indexOf("\nFROM ", dockerfile.indexOf(" AS web")));
  const copied = [...web.matchAll(/^COPY (?!--)(.+) (\S+)$/gm)].flatMap((m) => m[1].split(/\s+/));
  const covered = (f: string) =>
    copied.some((c) => (c.includes("*") ? new RegExp(`^${c.replace(/\./g, "\\.").replace(/\*/g, "[^/]*")}$`).test(f) : f === c || f.startsWith(`${c}/`)));
  const testDir = path.join(root, "apps/server/test");
  const reads = new Set<string>(["README.md"]); // this file's README (the export's name for README.public.md)
  for (const f of readdirSync(testDir).filter((n) => n.endsWith(".ts"))) {
    for (const m of readFileSync(path.join(testDir, f), "utf8").matchAll(/\bread\("([^"]+)"\)/g)) reads.add(m[1]);
  }
  // deploy/ is the reference install's (private, never exported or in the image); its tests read bare names inside it
  const needed = [...reads].filter((f) => !f.startsWith("apps/") && !f.startsWith("deploy/") && (f.includes("/") || /^(README|Dockerfile)/.test(f)));

  it.each(needed)("%s is copied into the web stage", (f) => {
    expect(covered(f), `${f}: add it to the web stage's COPY lines in the Dockerfile`).toBe(true);
  });

  it("found the files it should be checking", () => {
    expect(needed).toEqual(expect.arrayContaining(["Dockerfile", "README.md", "docker/compose.yml", "services/models/fetch_models.py", "services/models/manifest.json"]));
  });
});
