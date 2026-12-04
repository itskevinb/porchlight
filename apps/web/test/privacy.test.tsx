/// <reference types="node" />
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PrivacyMask } from "../src/components/PrivacyMask";

// Privacy zones over live view, snapshot tiles and playback (an overlay: the stream itself isn't masked).
const WINDOW: [number, number][] = [[0.6, 0.1], [0.9, 0.1], [0.9, 0.4], [0.6, 0.4]];
const html = (p: Parameters<typeof PrivacyMask>[0]) => renderToStaticMarkup(createElement(PrivacyMask, p));

describe("PrivacyMask", () => {
  it("draws nothing for a camera without privacy zones", () => {
    expect(html({ polygons: [], width: 1920, height: 1080, fit: "cover" })).toBe("");
    expect(html({ width: 1920, height: 1080, fit: "cover" })).toBe("");
  });

  it("covers the whole picture until its size is known (never a frame with the window showing)", () => {
    expect(html({ polygons: [WINDOW], width: 0, height: 0, fit: "contain" })).toContain('class="privacy-mask privacy-wait"');
  });

  it("puts the polygons in the picture's own pixels, fitted the way the picture is (cover = slice, contain = meet)", () => {
    const cover = html({ polygons: [WINDOW], width: 1920, height: 1080, fit: "cover" });
    expect(cover).toContain('viewBox="0 0 1920 1080"');
    expect(cover).toContain('preserveAspectRatio="xMidYMid slice"');
    expect(cover).toContain('points="1152,108 1728,108 1728,432 1152,432"');
    expect(cover).toContain('fill="#000"');
    expect(html({ polygons: [WINDOW], width: 704, height: 480, fit: "contain" })).toContain('preserveAspectRatio="xMidYMid meet"');
  });

  it("is on every player: live (camera page and Now tiles), snapshot tiles and recordings", () => {
    const src = (f: string) => readFileSync(join(__dirname, "../src", f), "utf8");
    expect(src("components/LiveVideo.tsx")).toContain("<PrivacyMask polygons={privacy}");
    expect(src("components/SnapshotTile.tsx")).toContain("<PrivacyMask polygons={privacy}");
    expect(src("components/RecordingPlayer.tsx")).toContain("<PrivacyMask polygons={privacy}");
    expect(src("components/Viewer.tsx")).toContain("privacy={camera.privacy}");
    expect(src("pages/Now.tsx").match(/privacy=\{camera\.privacy\}/g)).toHaveLength(3);
  });
});
