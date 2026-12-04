import { afterEach, describe, expect, it, vi } from "vitest";

// WEB-6: a subscription made with an older server key is replaced, not reused (pushes to it never arrive).
describe("sameKey", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("tells a subscription made with another server key", async () => {
    vi.resetModules();
    vi.stubGlobal("window", { fetch: () => Promise.reject(new TypeError("offline")), isSecureContext: false });
    const { sameKey } = await import("../src/push");
    const key = new Uint8Array([4, 1, 2, 3]);
    expect(sameKey(new Uint8Array([4, 1, 2, 3]).buffer, key)).toBe(true);
    expect(sameKey(new Uint8Array([4, 9, 9, 9]).buffer, key)).toBe(false);
    expect(sameKey(new Uint8Array([4, 1, 2]).buffer, key)).toBe(false);
    expect(sameKey(null, key)).toBe(true); // the browser doesn't say: keep it
  });
});

describe("only when unusual", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads the per-camera choice, null when the install has it off, and saves one camera at a time", async () => {
    vi.resetModules();
    const f = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ error: "not found" }), { status: 404 }));
    vi.stubGlobal("window", { fetch: f, isSecureContext: false });
    vi.stubGlobal("fetch", f);
    const { setOnlyUnusual, unusualPrefs } = await import("../src/push");
    expect(await unusualPrefs()).toBeNull();
    f.mockImplementation(async () => new Response(JSON.stringify({ cameras: ["back_yard"], only: [] }), { status: 200 }));
    expect(await unusualPrefs()).toEqual({ cameras: ["back_yard"], only: [] });
    f.mockImplementation(async () => new Response(JSON.stringify({ only: ["back_yard"] }), { status: 200 }));
    expect(await setOnlyUnusual("back_yard", true)).toEqual({ only: ["back_yard"] });
    expect(f.mock.calls.at(-1)).toMatchObject(["/api/unusual", { method: "POST", body: '{"camera":"back_yard","only":true}' }]);
  });
});
