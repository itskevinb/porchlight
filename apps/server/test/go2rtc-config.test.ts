import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// SEC-1 (docs/review-2026-11.md): go2rtc's API answered the whole LAN with no sign-in and origin "*", so any LAN host
// or any web page in a home browser could read the HomeKit keys, replace the config and restart go2rtc into running
// commands. The deployed config keeps the LAN to read paths and HomeKit pairing (Porchlight patch 0002), and these
// checks keep it that way.
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const live = (text: string) => text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

/** The top-level `name:` block of a YAML file, comments dropped. */
function block(text: string, name: string): string {
  const lines = live(text).split("\n");
  const i = lines.findIndex((l) => l === `${name}:`);
  if (i < 0) return "";
  const out: string[] = [];
  for (const l of lines.slice(i + 1)) {
    if (/^\S/.test(l)) break;
    out.push(l);
  }
  return out.join("\n");
}
const list = (b: string, key: string): string[] | null => {
  const m = b.match(new RegExp(`^\\s+${key}:\\s*(\\[.*\\])\\s*$`, "m"));
  return m ? JSON.parse(m[1].replace(/([[,]\s*)([A-Za-z][\w-]*)(?=\s*[\],])/g, '$1"$2"')) : null;
};

// deploy/ stays private (scripts/export-public.sh): the public tree checks only its own compose file and patch.
const PRIVATE = existsSync(path.join(root, "deploy/go2rtc/go2rtc.yaml"));

describe("go2rtc in the public tree", () => {
  it("no origin * in the compose file", () => {
    expect(live(read("docker/compose.yml"))).not.toMatch(/origin["']?\s*:\s*["']?\*/);
  });

  it("the image carries the LAN guard and runs its tests", () => {
    expect(read("docker/go2rtc/patches/0002-lan-guard.patch")).toContain("+porchlight.2");
    expect(read("docker/go2rtc.Dockerfile")).toContain("go test ./internal/api/");
  });

  it("the image retries a failed preload (patch 0004) and runs its tests", () => {
    const patch = read("docker/go2rtc/patches/0004-retry-failed-preloads.patch");
    expect(patch).toContain("+porchlight.3");
    expect(patch).toContain("preload_retry_test.go");
    // a retry never writes a config file (the first is HomeKit's state): no added non-test line calls one (context may)
    const added = patch.split(/^diff --git /m).filter((f) => !f.split("\n")[0].includes("_test.go"))
      .flatMap((f) => f.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"))).join("\n");
    expect(added).not.toMatch(/PatchConfig|SaveConfig|WriteFile/);
    expect(added).toContain("cancelPreloadRetry(src)");
    expect(read("docker/go2rtc.Dockerfile")).toContain("go test -run Preload ./internal/streams/");
    expect(read("docker/go2rtc.Dockerfile")).toContain('grep -q "+porchlight.3"');
  });
});

describe.skipIf(!PRIVATE)("go2rtc's API is closed to the LAN except what the LAN needs (SEC-1)", () => {
  const yaml = PRIVATE ? read("deploy/go2rtc/go2rtc.yaml") : "";
  const api = block(yaml, "api");

  it("no origin * anywhere go2rtc is configured", () => {
    for (const f of ["deploy/go2rtc/go2rtc.yaml", "deploy/go2rtc/go2rtc.service", "docker/compose.yml", "deploy/go2rtc/homekit.template.yaml"]) {
      expect(live(read(f)), f).not.toMatch(/origin["']?\s*:\s*["']?\*/);
    }
  });

  it("the LAN may only GET read paths, plus HomeKit's two pairing POSTs", () => {
    const lan = list(api, "lan_paths");
    expect(lan).not.toBeNull();
    const posts = lan!.filter((p) => p.includes(" "));
    expect(posts.sort()).toEqual(["POST /pair-setup", "POST /pair-verify"]);
    for (const p of lan!.filter((x) => !x.includes(" "))) {
      expect(["/api", "/api/stream.mjpeg", "/api/stream.m3u8", "/api/ws", "/api/frame.jpeg", "/api/frame.mp4", "/api/streams"], p).toContain(p);
    }
    for (const never of ["/", "/api/config", "/api/restart", "/api/exit", "/api/homekit", "/api/log", "/api/webrtc"]) expect(lan).not.toContain(never);
  });

  it("a wall panel's MSE socket (page served by HA) is the only other origin", () => {
    // one origin: Home Assistant's own page on the LAN (its address stays in the private deploy file)
    const origins = list(api, "lan_origins");
    expect(origins).toHaveLength(1);
    expect(origins![0]).toMatch(/^http:\/\/(10|172|192)\.[\d.]+:8123$/);
  });

  it("no unix socket, TLS or second listener that would skip the guard's loopback rule", () => {
    expect(api).toMatch(/^\s+listen: ":1984"$/m);
    expect(api).not.toMatch(/unix_listen|tls_listen|allow_paths/);
  });

  it("exec sources may only run ffmpeg", () => {
    expect(list(block(yaml, "exec"), "allow_paths")).toEqual(["ffmpeg"]);
  });

  it("install.sh refuses this config on a go2rtc without the guard", () => {
    const sh = read("deploy/porchlight/install.sh");
    const gate = sh.indexOf("porchlight[.]([2-9]");
    expect(gate).toBeGreaterThan(0);
    expect(gate).toBeLessThan(sh.indexOf("install -m 0644 deploy/go2rtc/go2rtc.yaml"));
    expect(read("docker/go2rtc/patches/0002-lan-guard.patch")).toContain('+porchlight.2');
    expect(read("docker/go2rtc.Dockerfile")).toContain("go test ./internal/api/");
  });

  describe("the Docker install (compose + guard.yaml)", () => {
    const guard = read("docker/go2rtc/guard.yaml");
    const compose = live(read("docker/compose.yml"));
    const configs = [...compose.matchAll(/"-config",\s*"([^"]+)"/g)].map((m) => m[1]);

    it("the LAN guard is on: a still frame only, no URL-dialling or admin path, ffmpeg-only exec", () => {
      expect(list(block(guard, "api"), "lan_paths")).toEqual(["/api/frame.jpeg"]);
      expect(list(block(guard, "exec"), "allow_paths")).toEqual(["ffmpeg"]);
      expect(live(guard)).not.toMatch(/origin|unix_listen|tls_listen|pair-/);
    });

    it("the guard is the LAST config go2rtc loads, after state.yaml, yours and the app's, so none can loosen it", () => {
      expect(configs[0]).toBe("/data/go2rtc/state.yaml");
      expect(configs.at(-1)).toBe("/etc/porchlight/go2rtc-guard.yaml");
      expect(configs.filter((c) => c.includes("guard"))).toHaveLength(1);
      expect(read("docker/go2rtc.Dockerfile")).toContain("COPY docker/go2rtc/guard.yaml /etc/porchlight/go2rtc-guard.yaml");
    });

    it("the app shares go2rtc's network (loopback = admin); nothing uses host networking or publishes :1984", () => {
      expect(compose).toMatch(/network_mode:\s*"service:go2rtc"/);
      expect(compose).not.toMatch(/network_mode:\s*["']?host/);
      expect(compose).not.toMatch(/\bpid:\s*["']?host|\bprivileged:/);
      for (const line of compose.split("\n").filter((l) => /^\s*-\s*["']?[\d.:\[\]a-f]*\d+:\d+/.test(l))) expect(line, line).not.toMatch(/(^|:)1984(:|\/|"|'|\s|$)/);
      expect(compose).not.toMatch(/expose:[^\n]*1984/);
      expect(JSON.parse(read("docker/porchlight.json")).go2rtcUrl).toBe("http://127.0.0.1:1984");
    });

    it("the app leaves a dead namespace by itself and has a healthcheck", () => {
      expect(compose).toContain('PORCHLIGHT_EXIT_WITHOUT_NETWORK: "10"');
      expect(compose).toContain("http://127.0.0.1:8090/healthz");
    });

    it("the Docker rules are also tested in Go, inside the image build", () => {
      const patch = read("docker/go2rtc/patches/0003-docker-guard-test.patch");
      expect(patch).toContain('lan := []string{"/api/frame.jpeg"}');
      expect(patch).toContain('"POST", "/pair-setup", 403');
      expect(read("docker/go2rtc.Dockerfile")).toContain("go test ./internal/api/");
    });

    it("the app gets MQTT_PASSWORD and ANTHROPIC_API_KEY from .env", () => {
      expect(compose).toContain("MQTT_PASSWORD: ${MQTT_PASSWORD:-}");
      expect(compose).toContain("OPENAI_API_KEY: ${OPENAI_API_KEY:-}");
      expect(compose).toContain("ANTHROPIC_API_KEY: ${ANTHROPIC_API_KEY:-}");
    });
  });
});
