import { describe, expect, it } from "vitest";
import { addedNotify, preset, presetHost, presetUrls, splitLogin, streamWarnings, describeStream } from "../src/cameras";

// WEB-9: a camera added in the app with the Package check on never pushed "package left/taken", and saving an edit
// dropped "package" from one that had it.
describe("addedNotify", () => {
  it("adds package alerts while the package check is on", () => {
    expect(addedNotify(true, ["person"], true)).toEqual(["person", "package"]);
    expect(addedNotify(true, [], true)).toEqual(["package"]);
  });
  it("leaves them out when the check is off, and sends no alerts without detection", () => {
    expect(addedNotify(true, ["person", "car"], false)).toEqual(["person", "car"]);
    expect(addedNotify(false, ["person"], true)).toEqual([]);
  });
  it("keeps sound alerts with or without detection", () => {
    expect(addedNotify(true, ["person"], false, ["glass_break"])).toEqual(["person", "glass_break"]);
    expect(addedNotify(false, ["person"], true, ["dog_bark"])).toEqual(["dog_bark"]);
  });
});

describe("camera presets", () => {
  it("builds addresses from a host, port 554 unless given", () => {
    expect(presetUrls(preset("dahua"), "192.0.2.50")).toEqual({
      main: "rtsp://192.0.2.50:554/cam/realmonitor?channel=1&subtype=0",
      sub: "rtsp://192.0.2.50:554/cam/realmonitor?channel=1&subtype=1",
    });
    expect(presetUrls(preset("tapo"), "cam.lan:8554")?.main).toBe("rtsp://cam.lan:8554/stream1");
    expect(presetUrls(preset("other"), "x")).toBeNull();
    expect(presetUrls(preset("hikvision"), " ")).toBeNull();
  });
  it("finds the host back when editing, or falls back to pasted addresses", () => {
    const u = presetUrls(preset("reolink"), "10.0.0.9")!;
    expect(presetHost(preset("reolink"), u.main, u.sub)).toBe("10.0.0.9");
    expect(presetHost(preset("reolink"), u.main, null)).toBeNull();
    expect(presetHost(preset("reolink"), "rtsp://10.0.0.9:554/h265Preview_01_main", u.sub)).toBeNull();
  });
  it("splits a login out of a pasted address", () => {
    expect(splitLogin(" rtsp://admin:p%40ss:x@10.0.0.5:554/live ")).toEqual({ url: "rtsp://10.0.0.5:554/live", user: "admin", password: "p@ss:x" });
    expect(splitLogin("rtsp://viewer@h/live")).toEqual({ url: "rtsp://h/live", user: "viewer", password: undefined });
    expect(splitLogin("rtsp://h/live")).toEqual({ url: "rtsp://h/live" });
  });
  it("describes streams and warns about H.265 and a missing sub stream", () => {
    expect(describeStream({ codec: "h264", width: 1920, height: 1080, fps: 14.98 })).toBe("H.264 · 1920×1080 · 15 fps");
    expect(streamWarnings({ codec: "hevc", width: 3840, height: 2160, fps: 15 }, null)).toHaveLength(2);
    expect(streamWarnings({ codec: "h264", width: 1920, height: 1080, fps: 15 }, null)).toEqual([]);
  });
});
