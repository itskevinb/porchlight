import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// TEST-1 (docs/review-2026-11.md): a test server listening on the wildcard address, fetched at 127.0.0.1, can get
// a port another process holds on 127.0.0.1 on macOS, and the request reaches the wrong server. Every test listens
// on 127.0.0.1 (test/listen.ts listenLocal, or listen(0, "127.0.0.1", cb)).
describe("test servers listen on 127.0.0.1", () => {
  it("no listen(0) without a host anywhere in test/", () => {
    const dir = path.dirname(new URL(import.meta.url).pathname);
    const bad: string[] = [];
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts") && n !== "listen-local.test.ts")) {
      readFileSync(path.join(dir, f), "utf8").split("\n").forEach((line, i) => {
        if (/\.listen\(\s*0\s*(\)|,\s*\(|,\s*\w+\s*\))/.test(line)) bad.push(`${f}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(bad).toEqual([]);
  });
});
