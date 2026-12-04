import { describe, expect, it, vi } from "vitest";
import { http } from "../src/http";

const answer = (status: number, body?: unknown) =>
  vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(body === undefined ? "" : JSON.stringify(body), { status }));

describe("http", () => {
  it("sends JSON only with a body and returns the answer", async () => {
    const f = answer(200, { ok: true });
    expect(await http("/api/x", { method: "POST", body: { a: 1 }, fetch: f })).toEqual({ ok: true });
    expect(f.mock.calls[0][1]).toMatchObject({ method: "POST", body: '{"a":1}', headers: { "content-type": "application/json" } });
    const g = answer(200);
    expect(await http("/api/x", { fetch: g })).toEqual({}); // an empty answer
    expect(g.mock.calls[0][1]?.headers).toEqual({ accept: "application/json" });
  });

  it("throws the server's message, else the status; a fixed one for a 404 when asked", async () => {
    await expect(http("/api/x", { fetch: answer(403, { error: "Only an admin can do this" }) })).rejects.toThrow("Only an admin can do this");
    await expect(http("/api/x", { fetch: answer(502) })).rejects.toThrow("Porchlight answered 502");
    await expect(http("/api/x", { notFound: "Not found", fetch: answer(404, { error: "no such moment" }) })).rejects.toThrow(/^Not found$/);
    await expect(http("/api/x", { fetch: answer(404, { error: "no such face" }) })).rejects.toThrow("no such face");
  });

  it("tells onError the status and the server's message", async () => {
    const onError = vi.fn();
    await expect(http("/api/auth/me", { fetch: answer(401, { error: "Sign in first" }), onError })).rejects.toThrow();
    expect(onError).toHaveBeenCalledWith(401, "Sign in first");
  });
});
