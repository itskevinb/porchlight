/// <reference types="node" />
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "vite";
import { describe, expect, it } from "vitest";
import { loadAbout, PUBLIC_SOURCE, resetAbout } from "../src/about";
import { SourceNoticeView } from "../src/components/SourceNotice";
import { PUBLIC_SOURCE as SERVER_PUBLIC_SOURCE } from "../../server/src/about";

// Findings 4.3-4.5 of the public release review (2026-12-02).
const src = (f: string) => readFileSync(join(__dirname, "../src", f), "utf8");

describe("the source notice (AGPL-3.0 section 13, 4.4)", () => {
  const html = (about: { version: string | null; source: string }) => renderToStaticMarkup(createElement(SourceNoticeView, { about }));

  it("links the running build's source code, the licence and the bundled libraries' licences", () => {
    const h = html({ version: "v0.2.0", source: "https://example.com/fork/tree/abc123" });
    expect(h).toContain('href="https://example.com/fork/tree/abc123"');
    expect(h).toContain(">Source code</a>");
    expect(h).toContain("Porchlight v0.2.0 is free software");
    expect(h).toContain('href="https://www.gnu.org/licenses/agpl-3.0.html"');
    expect(h).toContain('href="/licenses.md"');
  });

  it("reads the source address from the server at run time (a fork sets PORCHLIGHT_SOURCE_URL on its container)", async () => {
    resetAbout();
    const seen: string[] = [];
    const get = (async (url: string) => {
      seen.push(url);
      return new Response(JSON.stringify({ version: "v1.0.0", source: "https://example.com/fork" }), { status: 200 });
    }) as typeof fetch;
    expect(await loadAbout(get)).toEqual({ version: "v1.0.0", source: "https://example.com/fork" });
    expect(seen).toEqual(["/api/about"]);
    // No answer, or a strange one: the public repository, never a non-http link.
    for (const r of [new Response("nope", { status: 500 }), new Response(JSON.stringify({ source: "javascript:alert(1)" }))]) {
      resetAbout();
      expect((await loadAbout((async () => r) as typeof fetch)).source).toBe(PUBLIC_SOURCE);
    }
    resetAbout();
    expect(await loadAbout((async () => Promise.reject(new Error("offline"))) as typeof fetch)).toEqual({ version: null, source: PUBLIC_SOURCE });
    expect(PUBLIC_SOURCE).toBe(SERVER_PUBLIC_SOURCE);
    resetAbout();
  });

  it("is on the sign-in, first-run and invite pages and at the bottom of Settings", () => {
    expect(src("pages/SignIn.tsx").match(/<SourceNotice \/>/g)).toHaveLength(2);
    expect(src("pages/Setup.tsx").match(/<SourceNotice \/>/g)).toHaveLength(1);
    expect(src("pages/Settings.tsx")).toMatch(/<SourceNotice \/>\n {4}<\/div>\n {2}\);\n}/);
    // Nothing baked in at build time: the link must follow the server's environment.
    expect(src("about.ts")).not.toMatch(/__PORCHLIGHT_\w+__/);
  });
});

describe("what the app says goes to Anthropic and OpenAI (4.5)", () => {
  it("matches the README: close-ups that can show faces, up to three checks, packages, and Ask's log with indoor cameras", () => {
    const text = src("pages/Install.tsx").replace(/\s+/g, " ");
    expect(text).not.toContain("one snapshot of each outdoor alert");
    for (const s of ["OpenAI checks outdoor pictures first", "Anthropic (Claude) can receive the same pictures and text", "Outdoor picture checks are off", "Only Anthropic receives Ask", "alerts and people", "can show a face", "up to three times", "Alert in your words", "package check", "indoor cameras and heard sounds included", "Never sent: any picture from an indoor camera"])
      expect(text, s).toContain(s);
  });
});

describe("the web build (4.3)", () => {
  it("writes licenses.md with every bundled package's licence, the lantern icon's MIT text and the full Apache-2.0 text", async () => {
    const out = mkdtempSync(join(os.tmpdir(), "porchlight-web-build-"));
    try {
      await build({ root: join(__dirname, ".."), logLevel: "silent", build: { outDir: out, emptyOutDir: true, sourcemap: false } });
      const md = readFileSync(join(out, "licenses.md"), "utf8");
      const deps = Object.keys((JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies);
      for (const d of deps) expect(md, d).toMatch(new RegExp(`^## ${d.replace(/[/.]/g, "\\$&")} - `, "m"));
      expect(md).toContain("SIL Open Font License, Version 1.1");
      expect(md).toContain("## Lantern icon (IconOven camping-lantern");
      expect(md).toContain("Copyright (c) Appic Marketing (IconOven, https://iconoven.com/icons)");
      expect(md).toContain('## Settings and history icons (Lucide "settings" and "history"');
      expect(md).toContain("Copyright (c) 2026 Lucide Icons and Contributors");
      expect(md).toContain("## Apache License 2.0 (full text)");
      expect(md).toContain("TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION");
      expect(md).toContain("Porchlight is licensed under the GNU Affero General Public License v3.0.");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);
});
