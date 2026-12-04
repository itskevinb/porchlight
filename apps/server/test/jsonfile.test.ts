import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DeletedStore } from "../src/deleted.js";
import { DeliveryStore } from "../src/deliveries.js";
import { loadJson, saveJson } from "../src/jsonfile.js";
import { ReviewedStore } from "../src/reviewed.js";
import { VerdictStore } from "../src/verdicts.js";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "porchlight-json-"));

describe("state files", () => {
  it("reads a missing file as nothing and writes atomically", () => {
    const file = path.join(tmp(), "sub", "x.json");
    expect(loadJson(file)).toBeUndefined();
    saveJson(file, { a: 1 });
    expect(loadJson(file)).toEqual({ a: 1 });
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });

  // CORE-14: a damaged verdicts/reviewed/deliveries file used to throw at module load and crash-loop the app
  it("moves a damaged file aside and starts empty, so the app still starts", () => {
    const dir = tmp();
    const logs: string[] = [];
    for (const f of ["verdicts.json", "reviewed.json", "deliveries.json"]) writeFileSync(path.join(dir, f), '{"half');
    const err = console.error;
    console.error = (m: string) => void logs.push(m);
    try {
      expect(new VerdictStore(path.join(dir, "verdicts.json")).size).toBe(0);
      expect(new ReviewedStore(path.join(dir, "reviewed.json")).has("x")).toBe(false);
      expect(new DeliveryStore(dir).get("x")).toBeUndefined();
    } finally {
      console.error = err;
    }
    expect(logs.filter((l) => l.startsWith("STATE FILE DAMAGED"))).toHaveLength(3);
    const aside = readdirSync(dir).filter((f) => f.includes(".corrupt-"));
    expect(aside).toHaveLength(3);
    expect(readFileSync(path.join(dir, aside[0]), "utf8")).toBe('{"half'); // kept for a look
  });

  it("still stops on a damaged deleted.json (empty would list deleted moments again) and on other read errors", () => {
    const dir = tmp();
    writeFileSync(path.join(dir, "deleted.json"), "{oops");
    expect(() => new DeletedStore(path.join(dir, "deleted.json"))).toThrow();
    mkdirSync(path.join(dir, "folder.json"));
    expect(() => loadJson(path.join(dir, "folder.json"))).toThrow(/EISDIR/);
  });
});
