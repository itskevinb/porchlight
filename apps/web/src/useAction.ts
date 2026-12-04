import { useState } from "react";

// The busy/error wrapper every settings page had its own copy of. run() resolves true when fn worked, false when it
// threw (its message is in `error`); it never rejects. `busyWith` names what is running (HomeKit's per-camera rows).
const CANCELLED = /NotAllowedError|cancel|abort/i; // a passkey sheet dismissed: not worth an error

export function useAction(o: { quietCancel?: boolean } = {}) {
  const [busyWith, setBusyWith] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function run(fn: () => Promise<unknown>, what = "busy"): Promise<boolean> {
    setBusyWith(what);
    setError(null);
    try {
      await fn();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(o.quietCancel && CANCELLED.test(msg) ? null : msg);
      return false;
    } finally {
      setBusyWith(null);
    }
  }
  return { busy: busyWith !== null, busyWith, error, setError, run };
}
