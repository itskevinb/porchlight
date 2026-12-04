import { beforeAll, describe, expect, it, vi } from "vitest";

let parse: typeof import("../src/router").parse;
beforeAll(async () => {
  vi.stubGlobal("window", { addEventListener: () => {} });
  ({ parse } = await import("../src/router"));
});

describe("parse", () => {
  it("decodes ids", () => {
    expect(parse("/camera/front%20porch")).toEqual({ page: "camera", id: "front porch" });
    expect(parse("/moments/a%2Fb")).toEqual({ page: "moment", id: "a/b" });
  });

  it("opens Settings → Off-site copies", () => {
    expect(parse("/settings/offsite")).toEqual({ page: "offsite" });
    expect(parse("/settings/offsite/x")).toEqual({ page: "missing" });
  });

  it("opens Camera health at /settings/health (the health push's link)", () => {
    expect(parse("/settings/health")).toEqual({ page: "health" });
    expect(parse("/settings/health/x")).toEqual({ page: "missing" });
  });

  it("answers missing for a malformed %-escape instead of throwing (it blanked the app, WEB-7)", () => {
    expect(parse("/camera/%E0%A4%A")).toEqual({ page: "missing" });
    expect(parse("/moments/100%")).toEqual({ page: "missing" });
  });
});
