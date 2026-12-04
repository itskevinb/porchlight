import os from "node:os";

/**
 * Docker install: the app runs inside go2rtc's network namespace (compose `network_mode: service:go2rtc`). If go2rtc's
 * container is restarted on its own (a crash, a manual restart), Docker gives it a new namespace and the app is left in
 * the old, dead one: only `lo`, so no web UI, no phone alerts, no smoke / CO push. A restarted app container joins the
 * current namespace, so the app simply exits (its restart policy brings it back) once it has had no network interface
 * but loopback for `afterSeconds`. Set by PORCHLIGHT_EXIT_WITHOUT_NETWORK (seconds); off when unset, so installs that
 * have no such namespace (a systemd install, dev) never exit over this.
 */
export function hasNetwork(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): boolean {
  return Object.values(interfaces).some((list) => (list ?? []).some((i) => !i.internal));
}

export function watchNetwork(
  afterSeconds: number,
  o: { check?: () => boolean; exit?: () => void; log?: (m: string) => void; everyMs?: number } = {},
): () => void {
  const check = o.check ?? hasNetwork;
  const exit = o.exit ?? (() => process.exit(1));
  const log = o.log ?? ((m) => console.error(m));
  const everyMs = o.everyMs ?? 2000;
  let lostAt: number | null = null;
  const t = setInterval(() => {
    if (check()) return void (lostAt = null);
    lostAt ??= Date.now();
    if (Date.now() - lostAt >= afterSeconds * 1000) {
      log(`no network interface for ${afterSeconds} s (go2rtc's container was probably restarted): exiting so Docker restarts the app into its network`);
      clearInterval(t);
      exit();
    }
  }, everyMs);
  t.unref();
  return () => clearInterval(t);
}
