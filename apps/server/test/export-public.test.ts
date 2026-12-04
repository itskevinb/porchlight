import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { deflateSync, gzipSync } from "node:zlib";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// The public export (scripts/export-public.sh) refuses to finish on any private detail: the house's addresses,
// camera and stream names, people, other apps, keys. On 2026-12-01 it refused with 157 hits in ~30 files that had
// crept in since October, unnoticed because nothing ran it. This runs the real export on every test run, so a new
// one fails here first. scripts/ and git aren't in the public tree or on the reference install: skipped there.
//
// This file is exported, so it never names anything private, whole or in parts: the scrub's checks run here against a
// made-up list (CANARIES). The real list lives in the private scripts/scrub-private.txt and is tested in
// export-public.private.test.ts, which the export never copies.
const ROOT = path.join(import.meta.dirname, "../../..");
const SCRIPT = path.join(ROOT, "scripts/export-public.sh");
const hasGit = spawnSync("git", ["-C", ROOT, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" }).stdout?.trim() === "true";
const tmp = mkdtempSync(path.join(tmpdir(), "porchlight-export-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// Made-up private details: a name, a short word, a repo, a /24, a /16 and a /10, and one allowed public name.
const CANARIES = `# test list
match zanzibar
match (?<![a-z])qix(?![a-z])
match quokka-private
match (?<![a-z])yard_?bell
net 198.51.100.0/24
net 198.18.0.0/16
net 240.0.0.0/10
allow github\\.com/example/zanzibar(?![-\\w/])
known Zanzibar's porch
known 198.51.100.7
`;
const LIST = path.join(tmp, "canaries.txt");
writeFileSync(LIST, CANARIES);

// SCRUB_LIST only when a test passes one: a stray one in the environment must not reach the real export
// and a local time zone that isn't UTC, so the commit's dates show whether the export pins them
const env = (list?: string) => {
  const { SCRUB_LIST: _, ...rest } = process.env;
  return { ...rest, TZ: "Etc/GMT+5", ...(list ? { SCRUB_LIST: list } : {}) };
};
const run = (args: string[], list?: string, script = SCRIPT) => spawnSync("bash", [script, ...args], { cwd: ROOT, encoding: "utf8", env: env(list) });
const scrub = (dir: string, list = LIST) => run(["--scrub", dir], list).status;

describe.skipIf(!existsSync(SCRIPT) || !hasGit)("public export", () => {
  it("exports the working tree with no private details (fix the file, never the scrub list)", () => {
    // tracked files as they are on disk: run after `git add` for a new file to count
    const out = path.join(tmp, "public");
    const r = run([out]);
    expect(r.stderr, r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(readdirSync(out)).toContain("README.md");
    expect(existsSync(path.join(out, "apps/ios"))).toBe(false); // the iPhone app stays private
    const files = execFileSync("git", ["-C", out, "ls-files"], { encoding: "utf8" }).trim().split("\n");
    expect(files.filter((f) => /(^|\/)[^/]*\.private\.[^/]*$/.test(f) || f.startsWith("scripts/"))).toEqual([]); // the real list and its tests
    expect(execFileSync("git", ["-C", out, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim()).toBe("1");
    // By the owner's id-based noreply address: a bare <login>@users.noreply.github.com is credited to whoever owns that
    // login (the first public commit went to a stranger's account, 2026-12-01). The exact one: the private test.
    const who = run(["--identity"]).stdout.trim();
    expect(who).toMatch(/^Porchlight <\d+\+[\w-]+@users\.noreply\.github\.com>$/);
    const log = execFileSync("git", ["-C", out, "log", "-1", "--format=%an <%ae>%n%cn <%ce>"], { encoding: "utf8" }).trim();
    expect(log).toBe(`${who}\n${who}`);
    // dated in UTC: the local offset (-0500 on the first public commit) says where the owner lives
    const dates = execFileSync("git", ["-C", out, "log", "-1", "--format=%ai%n%ci"], { encoding: "utf8" }).trim().split("\n");
    for (const d of dates) expect(d).toMatch(/ \+0000$/);
  }, 120_000);

  it("never runs without a list: no scrub and no export", () => {
    const dir = mkdtempSync(path.join(tmp, "nolist-"));
    writeFileSync(path.join(dir, "f.txt"), "hello\n");
    expect(scrub(dir, path.join(tmp, "missing.txt"))).toBe(2);
    const empty = path.join(tmp, "empty.txt");
    writeFileSync(empty, "# nothing\n");
    expect(scrub(dir, empty)).toBe(2);
    const odd = path.join(tmp, "odd.txt");
    writeFileSync(odd, "match x\nmatchx y\n");
    expect(scrub(dir, odd)).toBe(2);
  }, 60_000);

  it("exports only against the real list: never another one, never a changed one", () => {
    // SCRUB_LIST is for --scrub alone: a one-line list would otherwise export everything else unchecked
    const one = path.join(tmp, "one.txt");
    writeFileSync(one, "match zanzibar\n");
    for (const list of [one, path.join(tmp, "missing.txt")]) {
      const out = path.join(tmp, `other-list-${path.basename(list)}`);
      const r = run([out], list);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/SCRUB_LIST is only for --scrub/);
      expect(existsSync(out)).toBe(false);
    }
    // the script beside a list other than the one it's pinned to (here: the canaries), or none at all
    const root = mkdtempSync(path.join(tmp, "root-"));
    mkdirSync(path.join(root, "scripts"));
    for (const f of ["export-public.sh", "scrub.pl"]) copyFileSync(path.join(ROOT, "scripts", f), path.join(root, "scripts", f));
    const copy = path.join(root, "scripts/export-public.sh");
    const out = path.join(tmp, "short-list");
    let r = run([out], undefined, copy);
    expect(r.stderr).toMatch(/no private list/);
    copyFileSync(LIST, path.join(root, "scripts/scrub-private.txt"));
    r = run([out], undefined, copy);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/isn't the one this script was pinned to/);
    expect(existsSync(out)).toBe(false);
  }, 60_000);

  it("leaves out every path with private as a word, in any case", () => {
    const root = mkdtempSync(path.join(tmp, "repo-"));
    mkdirSync(path.join(root, "scripts"));
    copyFileSync(SCRIPT, path.join(root, "scripts/export-public.sh"));
    const names = ["apps/x.private.test.ts", "apps/x.Private.test.ts", "apps/private.test.ts", "apps/a-private.json", "apps/notes.private",
      "apps/NOTES_PRIVATE.md", "apps/private/x.ts", "apps/x.private.d/y.ts", "apps/privacy.ts", "apps/privately.ts", "apps/ok.ts"];
    for (const n of names) {
      mkdirSync(path.dirname(path.join(root, n)), { recursive: true });
      writeFileSync(path.join(root, n), "x\n");
    }
    execFileSync("git", ["-C", root, "init", "-q"]);
    execFileSync("git", ["-C", root, "add", "-A"]);
    const r = run(["--files"], undefined, path.join(root, "scripts/export-public.sh"));
    expect(r.stdout.trim().split("\n").sort()).toEqual(["apps/ok.ts", "apps/privacy.ts", "apps/privately.ts"]);
  }, 60_000);

  it("stops when its list no longer catches a known detail, and never prints the list", () => {
    const dir = mkdtempSync(path.join(tmp, "known-"));
    writeFileSync(path.join(dir, "f.txt"), "hello\n");
    const variant = (name: string, text: string) => {
      const f = path.join(tmp, name);
      writeFileSync(f, text);
      return run(["--scrub", dir], f);
    };
    // an allow line that covers a known detail, a match line swapped for a harmless one, a net taken out
    for (const [name, text] of [
      ["allow-name.txt", `${CANARIES}allow zanzibar\n`],
      ["allow-ip.txt", `${CANARIES}allow 198\\.51\\.100\\.7\n`],
      ["swapped.txt", CANARIES.replace("match zanzibar", "match zebra")],
      ["no-net.txt", CANARIES.replace("net 198.51.100.0/24\n", "")],
    ]) {
      const r = variant(name, text);
      expect(r.status, name).toBe(2);
      expect(r.stderr, name).toMatch(/list line \d+: a known private detail isn't caught/);
    }
    // a broken pattern names its line, never the list's text
    const r = variant("broken.txt", "match zanzibar\nmatch (unclosed\n");
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/list line 2: not a valid pattern/);
    expect(r.stderr).not.toMatch(/zanzibar|unclosed/);
    expect(variant("odd-net.txt", "match zanzibar\nnet 198.51.100/24 here\n").stderr).not.toMatch(/198/);
  }, 60_000);

  it("refuses each kind of private detail, however it's spelled, and allows only the listed public names", () => {
    const dir = path.join(tmp, "scrub");
    mkdirSync(dir);
    const hits = (text: string) => {
      writeFileSync(path.join(dir, "f.txt"), `${text}\n`);
      return scrub(dir);
    };
    for (const bad of [
      // names in any case, short ones as words (also inside identifiers and run into others in camelCase)
      "zanzibar", "ZanZibar's porch", "const qix = 1", "qix2", "panel_qix", "quokka-private", "qixPhone", "homeQix",
      "panelQix2", "QIXPhone", "frontYardBell", "yard_bell",
      // addresses: dotted, a bare prefix, hex, IPv4-mapped IPv6, octal parts, one decimal number; each kind of range
      "rtsp://198.51.100.7:8554/x", "198.51.100.", "198.18.4.2", "198.18.", "240.12.0.9", "240.63.",
      "0xc6336407", "0xc63364", "::ffff:c633:6407", "::ffff:c612:0402", "0306.063.0144.07", "0306.022.", "0306.063.0144.", "3323069442",
      // hex without 0x, 6to4, dashed or underscored, reverse DNS
      "c6336407", "2002:c633:6407::1", "198-51-100-7", "198_51_100_7", "host_198_18_4_2", "7.100.51.198.in-addr.arpa", "100.51.198.in-addr.arpa",
      // split into string literals: joined with +, commas (a join helper), Python's adjacent literals, across lines
      'const n = "zanz" + "ibar";', 'j("zan", "zi", "bar")', "name = ('zanz' 'ibar')", 'x = "zanz" +\n  "ibar"', "`zanz` + `ibar`",
      // numbers joined into an address, char codes, escapes, base64, hex
      "[198, 51, 100, 7].join('.')", '[198, 18].join(".") + "4.2"', "String.fromCharCode(122, 97, 110, 122, 105, 98, 97, 114)",
      // numbers in a tuple or a call, byte arrays as text
      "addr = (198, 51, 100, 7)", "ip(198,51,100,7)", "{198, 18, 4, 2}", "Buffer.from([122, 97, 110, 122, 105, 98, 97, 114])",
      "bytes([0x7a, 0x61, 0x6e, 0x7a, 0x69, 0x62, 0x61, 0x72])", "new Uint8Array([113, 105, 120])",
      // Python's prefixed literals, a backslash continuation, comments between the parts
      'b"zanz" b"ibar"', "f'zanz' 'ibar'", 'x = "zanz" \\\n  "ibar"', 'x = "zanz" /* hm */ + "ibar"', 'x = "zanz" + // hm\n  "ibar"',
      'x = ("zanz"  # hm\n  "ibar")',
      // percent-encoding, HTML entities
      "zan%7Aibar", "zan&#122;ibar", "&#x7a;anzibar",
      '"\\x7a\\x61nzibar"', '"\\u007aanzibar"', '"\\u{7a}anzibar"', '"\\172anzibar"',
      'Buffer.from("emFuemliYXI=", "base64")', "atob('emFuemliYXI')", 'bytes.fromhex("7a616e7a69626172")',
      // quoted or hex parts, longer number lists, escaped bytes, a range's short form, IPv6 tails, grouped or signed numbers
      '["198","51","100","7"].join(".")', "['198', '18'].join('.')", "[0xc6, 0x33, 0x64, 0x07]", "[198, 51, 100, 7, 8090]",
      '"\\xc6\\x33\\x64\\x07"', "198.18/16", "198.51.100/24", "::c633:6407", "64:ff9b::c633:6407", "3,323,069,442",
      "3_323_069_442", "-971897854",
      // base64 with other bytes beside the name, of gzip, of base64; hex with colons
      `"${Buffer.concat([Buffer.from([0xe9, 0x00]), Buffer.from(" Zanzibar's")]).toString("base64")}"`,
      `"${gzipSync("by zanzibar").toString("base64")}"`, `"${Buffer.from(Buffer.from("zanzibar").toString("base64")).toString("base64")}"`,
      "7a:61:6e:7a:69:62:61:72",
      // the allowed name only as itself
      "github.com/example/zanzibar/blob/main/x", "github.com/example/zanzibar-fork",
    ])
      expect(hits(bad), bad).toBe(1);
    for (const ok of [
      "rtsp://192.0.2.10/x", "198.51.101.7", "198.19.0.1", "240.64.0.1", "porch_cam", "the owner", "qixotic", "zanzi bar",
      "https://github.com/example/zanzibar", "3323069441000", "0xc6336500", "c6336500", "2026-12-03", "198-51-101-7",
      "rgba(10, 20, 30, 1)", "[1, 2, 3, 4, 5]", "backyardBells", "qixotic", "Qixotic", "198.19/16", "1,000,000", "-1",
    ])
      expect(hits(ok), ok).toBe(0);
    rmSync(path.join(dir, "f.txt"));
    writeFileSync(path.join(dir, "zanzibar.jpg"), "x"); // file names too
    expect(scrub(dir)).toBe(1);
  }, 60_000);

  it("reads every file: binaries, UTF-16, gzip, PNG text chunks, any LICENSE or lock file, exempt files only as published", () => {
    const name = "Zanzibar";
    const chunk = (type: string, body: Buffer) => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(body.length, 0);
      head.write(type, 4, "latin1");
      return Buffer.concat([head, body, Buffer.alloc(4)]);
    };
    const png = (type: string, body: Buffer) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk(type, body)]);
    const cases: [string, Buffer | string][] = [
      ["blob.bin", Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(`owner ${name}`), Buffer.from([0, 0])])],
      ["utf16.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`hello ${name}`, "utf16le")])],
      ["notes.txt.gz", gzipSync(`made by ${name}\n`)],
      ["split.ts.gz", gzipSync(`const n = "Zanz" + "ibar";\n`)],
      ["two.txt.gz", Buffer.concat([gzipSync("hello\n"), gzipSync(`made by ${name}\n`)])], // a second gzip member
      ["tail.gz", Buffer.concat([gzipSync("hello\n"), Buffer.from(`made by ${name}`)])], // bytes after the gzip
      ["raw.z", deflateSync(`made by ${name}`)], // raw zlib
      ["nul.ts", Buffer.from(`// \0\nconst n = "Zanz" + "ibar";\n`)], // text after a NUL: still read joined
      ["nul2.ts", Buffer.from(`\0\0${Buffer.from(name).toString("base64")}\n`)], // and decoded
      // archives it can't open: refused whatever they hold
      ["a.zip", Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), Buffer.alloc(30)])],
      ["a.bz2", Buffer.from("BZh91AY&SY", "latin1")],
      ["a.xz", Buffer.concat([Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]), Buffer.alloc(10)])],
      ["a.zst", Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(10)])],
      ["icon.png", png("tEXt", Buffer.from(`Author\0${name}`, "latin1"))],
      ["icon2.png", png("zTXt", Buffer.concat([Buffer.from("Comment\0\0", "latin1"), deflateSync(`by ${name}`)]))],
      ["sub/LICENSE", `Copyright ${name}\n`],
      ["sub/package-lock.json", `{"author": "${name}"}\n`],
      ["services/search/bpe_simple_vocab_16e6.txt.gz", gzipSync("not the published vocabulary\n")],
    ];
    for (const [file, body] of cases) {
      const dir = mkdtempSync(path.join(tmp, "bin-"));
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), body);
      expect(scrub(dir), file).toBe(1);
    }
    const clean = mkdtempSync(path.join(tmp, "bin-"));
    writeFileSync(path.join(clean, "icon.png"), png("tEXt", Buffer.from("Software\0porchlight", "latin1")));
    writeFileSync(path.join(clean, "blob.bin"), Buffer.from([0, 1, 2, 3, 255, 0]));
    expect(scrub(clean)).toBe(0);
  }, 60_000);
});
