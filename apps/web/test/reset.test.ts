/// <reference types="node" />
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// WEB-2 as a check: any module-level let/Map/Set in src either clears itself through registerReset (src/reset.ts), so
// sign-out and an account switch drop it, or is listed here with the reason it holds nothing about the signed-in person.
const NOT_PERSONAL: Record<string, string> = {
  "auth.ts:state": "the sign-in state itself (set() runs the resets)",
  "auth.ts:lastUser": "whose data the caches hold (set() compares it)",
  "auth.ts:listeners": "React subscribers",
  "auth.ts:siteHost": "the install's HTTPS name, the same for everyone",
  "auth.ts:sitePasskeys": "whether this address takes passkeys, the same for everyone",
  "auth.ts:siteOk": "whether /site has answered, the same for everyone",
  "auth.ts:siteAgain": "the /site retry in flight",
  "about.ts:cached": "the install's version and source-code link (GET /api/about, open), the same for everyone",
  "auth.ts:retry": "the start-up retry timer",
  "auth.ts:meAt": "when /me last answered (backInView)",
  "format.ts:twelve": "12/24 h clock, set by auth.ts at every sign-in",
  "format.ts:days": "today's bounds in the house zone (a cache, the same for everyone)",
  "zone.ts:house": "the house's time zone, the same for everyone, set by auth.ts at every sign-in",
  "zone.ts:formats": "Intl formatters by zone name",
  "tiles.ts:listeners": "React subscribers (the tile prefs are per device, in localStorage)",
  "router.tsx:listeners": "React subscribers",
  "reset.ts:resets": "the registry",
  "components/LiveVideo.tsx:player": "the go2rtc player script, loaded once",
};

const SRC = join(__dirname, "../src");
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(f) ? [p] : [];
  });

describe("resetClientState registry", () => {
  it("covers every module-level let, Map and Set in apps/web/src", () => {
    const missing: string[] = [];
    for (const f of files(SRC)) {
      const text = readFileSync(f, "utf8");
      const name = relative(SRC, f);
      const decls = [...text.matchAll(/^(?:export )?(?:let (\w+)|const (\w+)(?::[^=]+)? = new (?:Map|Set|WeakMap)\b)/gm)].map((m) => m[1] ?? m[2]);
      const resets = [...text.matchAll(/registerReset\(([\s\S]*?)\);\n/g)].map((m) => m[1]).join("\n");
      for (const d of decls) {
        if (NOT_PERSONAL[`${name}:${d}`]) continue;
        if (!new RegExp(`\\b${d}\\b`).test(resets)) missing.push(`${name}: ${d}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("finds the caches it should (the scan itself works)", () => {
    const api = readFileSync(join(SRC, "api.ts"), "utf8");
    expect(api).toMatch(/^const cache = new Map/m);
    const ask = readFileSync(join(SRC, "pages/Ask.tsx"), "utf8");
    expect(ask).toMatch(/^let last\b/m);
  });
});
