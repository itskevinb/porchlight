import type { Request } from "express";
import { describe, expect, it } from "vitest";
import { adminOnly, isAdmin } from "../src/admin.js";

const req = (user?: { admin: boolean }) => ({ user }) as unknown as Request;

describe("the one admin rule", () => {
  it("is an admin, or anyone with sign-in off; a missing user with sign-in on is refused", () => {
    expect(isAdmin(undefined, req())).toBe(true);
    expect(isAdmin({}, req({ admin: true }))).toBe(true);
    expect(isAdmin({}, req({ admin: false }))).toBe(false);
    expect(isAdmin({}, req())).toBe(false); // fails closed (feedback's old copy let this through)
  });

  it("answers 403 with the route's own words", () => {
    let code = 0;
    let body: unknown;
    let passed = false;
    const res = { status: (c: number) => ((code = c), { json: (b: unknown) => (body = b) }) } as never;
    adminOnly(() => false, "Only an admin can change this")(req(), res, () => (passed = true));
    expect([code, body, passed]).toEqual([403, { error: "Only an admin can change this" }, false]);
    adminOnly(() => true, "x")(req(), res, () => (passed = true));
    expect(passed).toBe(true);
  });
});
