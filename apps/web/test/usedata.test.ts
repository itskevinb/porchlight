import { describe, expect, it } from "vitest";
import { loadKey, type Shown } from "../src/api";

// WEB-1: useData's fetches go through loadKey; a slow answer for the previous key must not reach the screen.
function screen() {
  let s: Shown<string> = { key: null, data: undefined, error: null };
  return {
    get: () => s,
    update: (f: (prev: Shown<string>) => Shown<string>) => {
      s = f(s);
    },
  };
}

function later<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const p = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { p, resolve, reject };
}

describe("loadKey", () => {
  it("drops an answer for a key that's no longer shown (Anna tapped, then Ben; Anna's answer lands last)", async () => {
    const view = screen();
    let current = "history:person:anna";
    const anna = later<string>();
    const ben = later<string>();
    const a = loadKey("history:person:anna", () => anna.p, () => current, view.update);
    current = "history:person:ben";
    const b = loadKey("history:person:ben", () => ben.p, () => current, view.update);
    ben.resolve("ben's moments");
    await b;
    anna.resolve("anna's moments");
    await a;
    expect(view.get()).toEqual({ key: "history:person:ben", data: "ben's moments", error: null });
  });

  it("drops a failure for an old key too, and keeps the last good data on a failed refresh of the current one", async () => {
    const view = screen();
    let current = "scrub:a";
    const old = later<string>();
    const p = loadKey("scrub:a", () => old.p, () => current, view.update);
    current = "scrub:b";
    await loadKey("scrub:b", async () => "b spans", () => current, view.update);
    old.reject(new Error("slow and failed"));
    await p;
    expect(view.get()).toEqual({ key: "scrub:b", data: "b spans", error: null });
    await loadKey("scrub:b", async () => Promise.reject(new Error("blip")), () => current, view.update);
    expect(view.get()).toEqual({ key: "scrub:b", data: "b spans", error: "blip" });
  });
});
