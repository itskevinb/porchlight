import type { CameraConfig, Config } from "../src/config.js";

// The config the HTTP tests start from: no go2rtc, no state folder, Claude off, two outdoor cameras. Each test changes
// only what it is about (testConfig({ stateDir, auth, cameras: [...] })), instead of pasting the whole literal.

/** A camera with only the fields the app needs to list and serve it. */
export const camera = (id: string, name: string, over: Partial<CameraConfig> = {}): CameraConfig =>
  ({ id, name, live: { tile: id, full: id }, indoor: false, describe: false, ...over }) as CameraConfig;

export const testAuth = (over: Partial<NonNullable<Config["auth"]>> = {}): NonNullable<Config["auth"]> =>
  ({ rpId: "porchlight.example.com", origins: ["https://porchlight.example.com"], publicUrl: "https://porchlight.example.com", trustProxy: "loopback", cookie: "porchlight_session", ...over }) as NonNullable<Config["auth"]>;

export function testConfig(over: Partial<Config> = {}): Config {
  return {
    port: 0,
    go2rtcUrl: "http://go2rtc.invalid",
    webDir: "/nonexistent",
    stateDir: "/nonexistent",
    claude: { model: "claude-haiku-5-5", maxPerHour: 0 },
    ask: { model: "claude-haiku-5-5", days: 7, maxLines: 1500, maxPerHour: 30, timeZone: "America/New_York" },
    cameras: [camera("back_yard", "Back yard"), camera("front_porch", "Front porch")],
    ...over,
  } as Config;
}
