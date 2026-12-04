import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Public review 2.5: the Docker install's containers started as root with every mount, and search's sign-in-less API
// was open to every container. Each container now drops to uid 1000 with no capabilities and no way to gain any,
// mounts only what it uses, and search sits on an internal network only go2rtc (and so the app) shares.
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const compose = read("docker/compose.yml")
  .split("\n")
  .map((l) => l.replace(/\s+#.*$/, ""))
  .filter((l) => !/^\s*#/.test(l))
  .join("\n");

/** Lines under a key at `indent` spaces, up to the next key at that indent or less. */
function section(text: string, key: string, indent: number): string {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => l === `${" ".repeat(indent)}${key}:` || l.startsWith(`${" ".repeat(indent)}${key}: `));
  if (i < 0) return "";
  const out = [lines[i]];
  for (const l of lines.slice(i + 1)) {
    if (l.trim() && l.search(/\S/) <= indent) break;
    out.push(l);
  }
  return out.join("\n");
}
const services = section(compose, "services", 0);
const names = [...services.matchAll(/^ {2}([a-z0-9]+):\s*$/gm)].map((m) => m[1]);
const svc = (n: string) => section(services, n, 2);
const anchor = section(compose, "x-porchlight", 0);
/** What a service mounts: its own volumes, else the anchor's. */
const mounts = (n: string) => {
  const own = section(svc(n), "volumes", 4);
  const src = own || (svc(n).includes("<<: *porchlight") ? section(anchor, "volumes", 2) : "");
  const inline = /volumes:\s*\[(.*)\]/.exec(src)?.[1];
  return inline ? inline.split(",").map((s) => s.trim().replace(/^"|"$/g, "")) : [...src.matchAll(/^\s+-\s+(.+)$/gm)].map((m) => m[1].trim());
};

describe("the Docker install's containers (2.5)", () => {
  it("knows every service", () => {
    expect(names).toEqual(expect.arrayContaining(["models", "go2rtc", "app", "recorder", "detect", "sound", "heard", "aim", "search"]));
  });

  it("no container keeps a capability past its start or can gain privileges", () => {
    expect(anchor).toContain('security_opt: ["no-new-privileges:true"]');
    expect(anchor).toContain("cap_drop: [ALL]");
    // root keeps only what entrypoint.sh's mkdir / chown / chmod and the switch to uid 1000 need
    expect(/cap_add:\s*\[(.*)\]/.exec(anchor)?.[1].split(",").map((s) => s.trim()).sort()).toEqual(["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"]);
    for (const n of names) {
      const b = svc(n);
      const own = b.includes("<<: *porchlight");
      expect(own || (b.includes("no-new-privileges:true") && b.includes("cap_drop: [ALL]")), n).toBe(true);
      expect(b, n).not.toMatch(/cap_add|privileged|user:\s*"?0/); // nothing adds back what the anchor drops
      for (const l of b.split("\n").filter((x) => x.includes("security_opt"))) expect(l.trim(), n).toBe('security_opt: ["no-new-privileges:true"]');
      if (!own) expect(b, n).toMatch(/user:\s*"1000:1000"/);
    }
  });

  it("drops to uid 1000 without root's group", () => {
    const sh = read("docker/entrypoint.sh");
    expect(sh).not.toContain("--keep-groups"); // kept group 0 (root) as a supplementary group
    // the group list comes from docker/groups.sh (compose group_add + the render nodes' group), which drops gid 0
    expect(sh).toContain("groups=$(sh /opt/porchlight/docker/groups.sh)");
    expect(read("docker/groups.sh")).toContain("grep -vx 0");
    expect(sh).toMatch(/setpriv --reuid=1000 --regid=1000 --clear-groups/);
    // search mounts the recordings read-only: no NAS note for a chown that can't happen there
    expect(sh).toMatch(/if \[ -w \/recordings \]; then\n\s+chown -h 1000:1000 \/recordings/);
  });

  it("root never follows a link in the folders uid 1000 owns (Fable L2)", () => {
    // a compromised service swaps /data/metrics for a link to /opt/porchlight/docker: root's next chown would hand it
    // the entrypoint, which the restart after runs as root
    const sh = read("docker/entrypoint.sh");
    const rootPart = sh.slice(sh.indexOf('if [ "$(id -u)" = 0 ]; then'), sh.indexOf("\nfi\n"));
    const code = rootPart.split("\n").map((l) => l.replace(/\s+#.*$/, "")).filter((l) => !/^\s*#/.test(l));
    const chowns = code.filter((l) => /\bchown\b/.test(l));
    expect(chowns.length).toBeGreaterThan(3);
    for (const l of chowns) expect(l.trim(), l).toMatch(/chown -h /);
    expect(code.join("\n")).not.toMatch(/\bchmod\b|chown -R|\bcp\b|\bmv\b|>\s*\/(?!dev\/null)/); // chmod has no -h: only as uid 1000
    expect(rootPart).toMatch(/if \[ -L "\/data\/\$d" \]; then echo "note: [^"]*"; continue; fi/);
    expect(rootPart).toMatch(/\[ ! -L "\$f" \] && \[ "\$\(stat -c %h "\$f"\)" = 1 \]/); // nor a hard link
    expect(sh.slice(sh.indexOf("\nfi\n"))).toMatch(/chmod 700 \/data\/credentials/);
  });

  it("mounts the settings and the recordings only where they're used", () => {
    const withConfig = names.filter((n) => mounts(n).some((m) => m.startsWith("./config:")));
    expect(withConfig.sort()).toEqual(["app", "go2rtc"]);
    expect(mounts("go2rtc")).toContain("./config:/config:ro");
    const withRecordings = names.filter((n) => mounts(n).some((m) => m.includes(":/recordings")));
    expect(withRecordings.sort()).toEqual(["app", "recorder", "search"]);
    expect(mounts("search").find((m) => m.includes(":/recordings"))).toMatch(/:ro$/);
    for (const n of names.filter((x) => x !== "models")) for (const m of mounts(n).filter((x) => x.startsWith("./models:"))) expect(m, n).toMatch(/:ro$/);
  });

  it("search's API is reachable only from go2rtc's network (the app), on a network with no way out", () => {
    expect(section(compose, "networks", 0)).toMatch(/ {2}search:\n {4}internal: true/);
    expect(svc("search")).toMatch(/networks: \[search\]/);
    expect(svc("go2rtc")).toMatch(/networks: \[default, search\]/);
    for (const n of names.filter((x) => x !== "search" && x !== "go2rtc")) expect(svc(n), n).not.toMatch(/networks:.*search/);
    expect(svc("app")).toMatch(/network_mode:\s*"service:go2rtc"/);
  });

  it("publishes the app's port on IPv4 only, at PORCHLIGHT_LISTEN, and tells the app where (2.2, PR 74 review)", () => {
    // a bare "8090:8090" also opens [::]:8090 through Docker's own forwarder, which hands IPv6 visitors over from the
    // gateway: private, so LAN, and forging with `gateway` trusted
    const ports = section(svc("go2rtc"), "ports", 4);
    expect(ports).toContain('- "${PORCHLIGHT_LISTEN:-0.0.0.0}:8090:8090"');
    expect(ports).not.toMatch(/-\s+"?8090:8090/);
    expect(svc("app")).toContain("PORCHLIGHT_LISTEN: ${PORCHLIGHT_LISTEN:-0.0.0.0}");
  });
});
