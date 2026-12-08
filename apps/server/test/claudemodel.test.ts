import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { checkModels, checkModelsUntilAnswered, claudeModelOf, forCamera, modelsInUse, modelsLine, perCamera, strayOverrides } from "../src/claudemodel.js";
import { render } from "../src/metrics.js";
import { parseConfig, type CameraConfig } from "../src/config.js";

const cam = (id: string): CameraConfig => ({ id, name: id, live: { tile: id, full: id }, indoor: false, describe: true }) as CameraConfig;
const SONNET = { model: "claude-sonnet-5-5", cameras: { yard_cam: "claude-haiku-5-5" } };

describe("a Claude model per camera", () => {
  it("claude.cameras[id], else the top-level claude.model", () => {
    expect(claudeModelOf(cam("porch_cam"), SONNET)).toBe("claude-sonnet-5-5");
    expect(claudeModelOf(cam("yard_cam"), SONNET)).toBe("claude-haiku-5-5");
    expect(claudeModelOf(cam("toString"), SONNET)).toBe("claude-sonnet-5-5"); // never an Object prototype key
    expect(claudeModelOf(cam("yard_cam"), { model: "m" })).toBe("m");
    expect(modelsLine([cam("porch_cam"), cam("yard_cam")], SONNET)).toBe("porch_cam claude-sonnet-5-5, yard_cam claude-haiku-5-5");
    expect(strayOverrides([cam("porch_cam"), cam("yard_cam")], { model: "m", cameras: { yard_cam: "x", gone_cam: "y" } })).toEqual(["gone_cam"]);
  });

  it("one client per model, shared by the cameras on it", () => {
    const made: string[] = [];
    const pick = perCamera(SONNET, (model) => (made.push(model), { model }));
    expect(pick(cam("porch_cam")).model).toBe("claude-sonnet-5-5");
    expect(pick(cam("drive_cam")).model).toBe("claude-sonnet-5-5");
    expect(pick(cam("yard_cam")).model).toBe("claude-haiku-5-5");
    expect(pick(cam("porch_cam"))).toBe(pick(cam("drive_cam")));
    expect(made).toEqual(["claude-sonnet-5-5", "claude-haiku-5-5"]);
    // a plain client is the same for every camera (tests, single-model installs)
    const one = { model: "m" };
    expect(forCamera(one, cam("yard_cam"))).toBe(one);
    expect(forCamera(pick, cam("yard_cam")).model).toBe("claude-haiku-5-5");
  });

  it("the override lives in the top-level claude block; a camera object takes none (its fingerprints stay put)", () => {
    const yard = { id: "yard_cam", name: "Yard", live: { tile: "a", full: "a" }, describe: true };
    expect(parseConfig({ cameras: [yard], claude: { model: "claude-sonnet-5-5", cameras: { yard_cam: "claude-haiku-5-5" } } }).claude.cameras).toEqual({ yard_cam: "claude-haiku-5-5" });
    expect(parseConfig({ cameras: [yard] }).claude.cameras).toEqual({});
    expect(() => parseConfig({ cameras: [yard], claude: { cameras: { yard_cam: "" } } })).toThrow();
    expect(() => parseConfig({ cameras: [{ ...yard, claude: { model: "claude-haiku-5-5" } }] })).toThrow();
  });

  it('thinking "disabled" is refused unless every picture model is Haiku (Sonnet 5.5 and Opus 5.5 answer it with a 400)', () => {
    const yard = { id: "yard_cam", name: "Yard", live: { tile: "a", full: "a" }, describe: true };
    const p = (claude: object) => () => parseConfig({ cameras: [yard], claude });
    expect(p({ model: "claude-haiku-5-5", thinking: "disabled" })).not.toThrow();
    expect(p({ thinking: "disabled" })).not.toThrow(); // the default model is Haiku
    expect(p({ model: "claude-sonnet-5-5", thinking: "disabled" })).toThrow(/works only on Haiku/);
    expect(p({ model: "claude-opus-5-5", thinking: "disabled" })).toThrow(/works only on Haiku/);
    expect(p({ model: "claude-haiku-5-5", thinking: "disabled", cameras: { yard_cam: "claude-sonnet-5-5" } })).toThrow(/works only on Haiku/);
    expect(p({ model: "claude-sonnet-5-5", thinking: "adaptive", cameras: { yard_cam: "claude-haiku-5-5" } })).not.toThrow();
  });
});

describe("model names checked at start", () => {
  const notFound = () => new Anthropic.NotFoundError(404, { type: "error", error: { type: "not_found_error", message: "model: claude-sonet-5-5" } }, "not found", new Headers());
  it("a mistyped name is said loudly and set to 1; a real one to 0; one lookup per name", async () => {
    const asked: string[] = [];
    const logged: string[] = [];
    const unknown = await checkModels(
      modelsInUse([cam("porch_cam"), cam("drive_cam"), cam("yard_cam")], { model: "claude-sonnet-5-5", cameras: { yard_cam: "claude-sonet-5-5" } }, "claude-haiku-5-5"),
      async (m) => {
        asked.push(m);
        if (m === "claude-sonet-5-5") throw notFound();
        return { id: m };
      },
      (l) => logged.push(l),
    );
    expect(unknown).toEqual({ unknown: ["claude-sonet-5-5"], failed: [] });
    expect(asked).toEqual(["claude-sonnet-5-5", "claude-sonet-5-5", "claude-haiku-5-5"]);
    expect(logged.join("\n")).toMatch(/UNKNOWN MODEL "claude-sonet-5-5"/);
    const text = render();
    expect(text).toContain('porchlight_claude_model_unknown{model="claude-sonet-5-5"} 1');
    expect(text).toContain('porchlight_claude_model_unknown{model="claude-sonnet-5-5"} 0');
  });

  it("a lookup that fails for another reason (offline) says nothing about the name", async () => {
    const logged: string[] = [];
    const unknown = await checkModels(["claude-offline-5-5"], async () => { throw new Anthropic.APIConnectionError({ message: "down" }); }, (l) => logged.push(l));
    expect(unknown).toEqual({ unknown: [], failed: ["claude-offline-5-5"] });
    expect(logged[0]).toMatch(/couldn't check/);
    expect(render()).not.toContain('model="claude-offline-5-5"');
  });

  it("a failed lookup is tried again, backing off, until Anthropic answers; it is never reported unknown", async () => {
    const waits: number[] = [];
    const asked: string[] = [];
    let down = 4; // the first four lookups of the mistyped name fail (offline); the good name is answered at once
    const unknown = await checkModelsUntilAnswered(
      ["claude-retry-ok-5-5", "claude-retry-typo-5-5"],
      async (m) => {
        asked.push(m);
        if (m === "claude-retry-typo-5-5" && down-- > 0) throw new Anthropic.APIConnectionError({ message: "down" });
        if (m === "claude-retry-typo-5-5") throw notFound();
        return { id: m };
      },
      { log: () => {}, sleep: async (ms) => void waits.push(ms), firstMs: 1000, maxMs: 4000 },
    );
    expect(unknown).toEqual(["claude-retry-typo-5-5"]);
    expect(waits).toEqual([1000, 2000, 4000, 4000]); // doubling, capped
    expect(asked.filter((m) => m === "claude-retry-ok-5-5")).toHaveLength(1); // an answered name isn't asked again
    expect(render()).toContain('porchlight_claude_model_unknown{model="claude-retry-typo-5-5"} 1');
  });

  it("while the lookups keep failing the gauge stays unset, and stopping ends the retries", async () => {
    let tries = 0;
    let stop = false;
    const unknown = await checkModelsUntilAnswered(["claude-down-5-5"], async () => {
      if (++tries === 3) stop = true;
      throw new Anthropic.InternalServerError(529, undefined, "overloaded", new Headers());
    }, { log: () => {}, sleep: async () => {}, stopped: () => stop });
    expect(unknown).toEqual([]);
    expect(tries).toBe(3);
    expect(render()).not.toContain('model="claude-down-5-5"');
  });
});
