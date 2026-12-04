import { afterEach, describe, expect, it, vi } from "vitest";
import { hasNetwork, watchNetwork } from "../src/netwatch.js";

describe("the app leaves a dead Docker network namespace (go2rtc's container was restarted)", () => {
  afterEach(() => vi.useRealTimers());
  const lo = { lo: [{ address: "127.0.0.1", internal: true }] } as never;
  const eth = { lo: lo.lo, eth0: [{ address: "172.18.0.2", internal: false }] } as never;

  it("only loopback = no network", () => {
    expect(hasNetwork(lo)).toBe(false);
    expect(hasNetwork(eth)).toBe(true);
    expect(hasNetwork({} as never)).toBe(false);
  });

  it("exits after the grace period, not before, and not if the network comes back", () => {
    vi.useFakeTimers();
    let net = false;
    const exit = vi.fn();
    watchNetwork(10, { check: () => net, exit, log: () => {}, everyMs: 1000 });
    vi.advanceTimersByTime(9000);
    expect(exit).not.toHaveBeenCalled();
    net = true;
    vi.advanceTimersByTime(5000);
    net = false;
    vi.advanceTimersByTime(9000);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2000);
    expect(exit).toHaveBeenCalledTimes(1);
  });
});
