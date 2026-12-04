import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { aboutBuild, PUBLIC_SOURCE } from "../src/about.js";
import { createApp } from "../src/app.js";
import { AuthStore } from "../src/auth.js";
import { testAuth, testConfig } from "./fixtures.js";
import { listenLocal } from "./listen.js";
import { memorySource } from "./memory-source.js";

// ArcFace R50 (InsightFace buffalo_l w600k_r50) is under a non-commercial licence: the author's own install only, copied by
// hand, never downloaded for anyone else. The models manifest is what Docker installs and releases fetch.
const manifest = JSON.parse(readFileSync(path.join(import.meta.dirname, "../../../services/models/manifest.json"), "utf8")) as {
  files: { name: string; url?: string; for?: string }[];
};

describe("models manifest", () => {
  it("never lists ArcFace or anything from InsightFace", () => {
    const bad = manifest.files.filter((f) => /arcface|insightface|buffalo|w600k/i.test(JSON.stringify(f)));
    expect(bad.map((f) => f.name)).toEqual([]);
    expect(manifest.files.length).toBeGreaterThan(0); // the file was read, not an empty list
  });
});

// Findings 4.1-4.5 of the public release review (2026-12-02): what the image and the web app hand to whoever runs or
// opens them. The Dockerfile and notices aren't in the image's own build stage, so those checks run in the repo only.
const ROOT = path.join(import.meta.dirname, "../../..");
const inRepo = existsSync(path.join(ROOT, "Dockerfile")) && existsSync(path.join(ROOT, "THIRD_PARTY_NOTICES.md"));

describe.skipIf(!inRepo)("the image's licences", () => {
  const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
  /** The final stage: everything after the last FROM. */
  const final = () => read("Dockerfile").split(/^FROM /m).at(-1)!;

  it("has Porchlight's licence and the third-party notices in it (4.1)", () => {
    expect(final()).toMatch(/^COPY LICENSE THIRD_PARTY_NOTICES\.md \/usr\/share\/doc\/porchlight\/$/m);
    const ignored = read(".dockerignore").split("\n").map((l) => l.trim());
    for (const f of ["LICENSE", "THIRD_PARTY_NOTICES.md", "*.md"]) expect(ignored).not.toContain(f);
  });

  it("lists the exact source of every Debian package and Python wheel in it, which the written offer points at (4.2)", () => {
    expect(final()).toContain("dpkg-query -W -f='${source:Package} ${source:Version}\\n' | sort -u > /usr/share/doc/porchlight/debian-sources.txt");
    expect(final()).toContain("pip list --format=freeze --disable-pip-version-check > /usr/share/doc/porchlight/python-packages.txt");
    const notices = read("THIRD_PARTY_NOTICES.md");
    expect(notices).toContain("/usr/share/doc/porchlight/debian-sources.txt");
    expect(notices).toContain("/usr/share/doc/porchlight/python-packages.txt");
    expect(notices).toContain("https://snapshot.debian.org/package/");
    expect(notices).toMatch(/\*\*Written offer\.\*\* For as long as we offer/);
    expect(notices).toMatch(/libgfortran/);
    expect(notices).toMatch(/opencv-python-headless \(github\.com\/opencv\/opencv-python/);
  });

  it("gives the source directions next to the download, in the README, not only inside the image (GPLv3 section 6(d))", () => {
    // README.public.md here, README.md in the public export.
    const readme = read(existsSync(path.join(ROOT, "README.public.md")) ? "README.public.md" : "README.md");
    const part = readme.slice(readme.indexOf("### Source for the image's GPL and LGPL parts"));
    expect(part).not.toBe(readme); // the section is there
    for (const f of ["debian-sources.txt", "python-packages.txt"])
      expect(part).toContain(`docker run --rm --entrypoint cat ghcr.io/itskevinb/porchlight:<tag> /usr/share/doc/porchlight/${f}`);
    expect(part).toContain("https://snapshot.debian.org/package/<package>/<version>/");
    expect(part).toMatch(/written offer/);
    expect(part).toContain("[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)");
  });

  it("points at the exact source of what isn't a Debian package or a wheel's own project", () => {
    const notices = read("THIRD_PARTY_NOTICES.md");
    // NodeSource's nodejs and the Intel packages are in debian-sources.txt but not on snapshot.debian.org.
    expect(notices).toContain("https://nodejs.org/dist/");
    for (const p of ["intel-compute-runtime", "intel-gmmlib", "intel-igc-core-2"]) expect(notices, p).toContain(`\`${p}\``);
    // Both wheels bundle GCC 8's libgfortran (and on x86 libquadmath; GFORTRAN_8 symbols only), from the manylinux_2_28
    // image, and the image is published for both architectures.
    expect(notices).toMatch(/libgfortran and\s+libquadmath in the numpy and opencv-python-headless wheels/);
    expect(notices).toMatch(/on x86\s+`libgfortran-83c28eba` and `libquadmath-2284e583`, on arm64 `libgfortran-e1b7dfc8` and no libquadmath/);
    expect(notices).toContain("AlmaLinux 8's `gcc` source package");
    // The runtime setting really is read at run time (/api/about test below); the build argument works too.
    expect(notices).toContain("docker compose build --build-arg PORCHLIGHT_SOURCE_URL=");
  });

  it("keeps the written offer open for as long as an image is offered, plus three years (each pull is a distribution)", () => {
    const notices = read("THIRD_PARTY_NOTICES.md");
    expect(notices).toMatch(/\*\*Written offer\.\*\* For as long as we offer a given image of Porchlight [^\n]+\n?[^\n]*for at least three years after we stop offering it/);
    expect(notices).not.toMatch(/three years after we last publish/);
  });

  it("lists everything else that comes with the image's Node.js, and the licence of our go2rtc patches", () => {
    const notices = read("THIRD_PARTY_NOTICES.md");
    expect(notices).toMatch(/\| npm and corepack[^\n]*\| npm: Artistic-2\.0; corepack: MIT/);
    expect(notices).not.toMatch(/nothing in the shipped tree is under a licence stricter than MPL-2\.0/);
    expect(notices).toContain("our patches in `docker/go2rtc/patches` are offered under the same MIT licence as go2rtc");
  });

  it("links the GHCR package to the public repository (its page then shows the README's source directions)", () => {
    expect(final().split("\n")).toContain('LABEL org.opencontainers.image.source="https://github.com/itskevinb/porchlight"');
  });

  it("ships the Lucide icons' ISC notice with the app", () => {
    const isc = read("apps/web/licenses/Lucide-ISC.txt");
    expect(isc).toContain("Copyright (c) 2026 Lucide Icons and Contributors");
    expect(isc).toContain("provided that the above\ncopyright notice and this permission notice appear in all copies");
    // Every icon Icon.tsx says it copied from Lucide is named in the notices.
    const copied = [...read("apps/web/src/components/Icon.tsx").matchAll(/\/\/ Lucide "([\w-]+)"/g)].map((m) => m[1]);
    expect(copied.length).toBeGreaterThan(0);
    const notices = read("THIRD_PARTY_NOTICES.md");
    for (const i of copied) expect(notices, i).toContain(`"${i}"`);
    expect(notices).toContain("apps/web/licenses/Lucide-ISC.txt");
  });

  it("ships the lantern icon's MIT copyright and permission notice with the app", () => {
    const mit = read("apps/web/licenses/IconOven-MIT.txt");
    expect(mit).toContain("Copyright (c) Appic Marketing");
    expect(mit).toContain("The above copyright notice and this permission notice shall be included");
    expect(read("THIRD_PARTY_NOTICES.md")).toContain("apps/web/licenses/IconOven-MIT.txt");
  });

  it("names every Intel package the image installs, with the compiler's LLVM licence (4.5)", () => {
    const debs = [...read("Dockerfile").matchAll(/\$(?:CR|IGC)\/([a-z0-9-]+?)_[\w.+-]+_amd64\.deb/g)].map((m) => m[1]);
    expect(debs).toEqual(["intel-igc-core-2", "intel-igc-opencl-2", "intel-opencl-icd", "libigdgmm12", "libze-intel-gpu1"]);
    const notices = read("THIRD_PARTY_NOTICES.md");
    for (const d of debs) expect(notices, d).toContain(`\`${d}\``);
    expect(notices).toContain("Apache-2.0 WITH LLVM-exception");
    expect(notices).not.toMatch(/Intel Graphics Compiler[^\n]*\| MIT \|$/m);
  });

  it("passes the release's tag and exact source tree into the image's environment, read at run time (4.4)", () => {
    expect(final()).toMatch(/ARG PORCHLIGHT_VERSION=\nARG PORCHLIGHT_SOURCE_URL=\nENV PORCHLIGHT_VERSION=\$PORCHLIGHT_VERSION PORCHLIGHT_SOURCE_URL=\$PORCHLIGHT_SOURCE_URL\n/);
    // Not baked into the web build: then a runtime PORCHLIGHT_SOURCE_URL would change only the share page.
    const web = read("Dockerfile").split(/^FROM /m).find((s) => s.startsWith("node AS web"))!;
    expect(web).not.toContain("PORCHLIGHT_SOURCE_URL");
    expect(read("apps/web/vite.config.ts")).not.toContain("PORCHLIGHT_SOURCE");
  });
});

describe("the web app's licence file (4.3)", () => {
  it("is served to anyone, signed in or not, as text the browser shows", async () => {
    const web = mkdtempSync(path.join(os.tmpdir(), "porchlight-web-"));
    try {
      writeFileSync(path.join(web, "index.html"), "<!doctype html>");
      writeFileSync(path.join(web, "licenses.md"), "# Licenses\n\n## hls.js - 1.7.4 (Apache-2.0)\n");
      const auth = new AuthStore(path.join(web, "auth.json"));
      const { app } = createApp({ config: testConfig({ webDir: web, auth: testAuth() }), source: memorySource([]), auth });
      const server = await listenLocal(app);
      try {
        const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/licenses.md`);
        expect(r.status).toBe(200);
        expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        expect(await r.text()).toContain("hls.js - 1.7.4 (Apache-2.0)");
      } finally {
        server.close();
      }
    } finally {
      rmSync(web, { recursive: true, force: true });
    }
  });
});

describe("the source address (AGPL-3.0 section 13, 4.4)", () => {
  it("never shows a login from the configured URL (a fork's token would land on the sign-in and share pages)", () => {
    expect(aboutBuild({ PORCHLIGHT_SOURCE_URL: "https://user:ghp_secret@example.com/fork.git" }).source).toBe("https://example.com/fork.git");
    expect(aboutBuild({ PORCHLIGHT_SOURCE_URL: "https://ghp_token@example.com/fork" }).source).toBe("https://example.com/fork");
    expect(aboutBuild({ PORCHLIGHT_SOURCE_URL: "ftp://example.com/x" }).source).toBe(PUBLIC_SOURCE);
    expect(aboutBuild({}).source).toBe(PUBLIC_SOURCE);
  });

  it("is open at /api/about without a session, read from the environment when the app starts", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-about-"));
    // Set and restore only these two: replacing process.env with a copy would cut later tests off Node's real environment.
    const was = { PORCHLIGHT_VERSION: process.env.PORCHLIGHT_VERSION, PORCHLIGHT_SOURCE_URL: process.env.PORCHLIGHT_SOURCE_URL };
    process.env.PORCHLIGHT_VERSION = "v3.1.4";
    process.env.PORCHLIGHT_SOURCE_URL = "https://user:tok@example.com/fork/tree/abc";
    try {
      const auth = new AuthStore(path.join(dir, "auth.json"));
      const { app } = createApp({ config: testConfig({ auth: testAuth() }), source: memorySource([]), auth });
      const server = await listenLocal(app);
      try {
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const r = await fetch(`${base}/api/about`);
        expect(r.status).toBe(200);
        expect(await r.json()).toEqual({ version: "v3.1.4", source: "https://example.com/fork/tree/abc", licence: "AGPL-3.0" });
        expect((await fetch(`${base}/api/cameras`)).status).toBe(401); // the rest of /api still needs a session
      } finally {
        server.close();
      }
    } finally {
      for (const [k, v] of Object.entries(was)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
