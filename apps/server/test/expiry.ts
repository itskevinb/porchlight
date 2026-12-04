/**
 * Expiry of a reviewed exception (rule 3 units, raw stream pipes). An exception that lapses must not block every
 * deploy on that day (install.sh runs npm test: DEPLOY-20 in docs/review-2026-11.md), so:
 * - with CI set (scripts/test-all.sh, the gate before every push, runs npm test with CI=1) it fails from 30 days
 *   before the date, so it's found well before;
 * - anywhere else (a bare npm test, the deploy on the reference install) it only warns, from 30 days before and after the date.
 * Returns the failure message, or null.
 */
export const WARN_DAYS = 30;

export function expiryProblem(what: string, until: string, now = Date.now(), ci = !!process.env.CI): string | null {
  if (until === "never") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) return `${what}: until must be YYYY-MM-DD or "never", got ${until}`;
  const days = Math.floor((new Date(until).getTime() - now) / 86_400_000);
  if (days > WARN_DAYS) return null;
  const msg = days < 0 ? `${what}: exception expired ${until}` : `${what}: exception expires ${until} (in ${days} days)`;
  if (ci) return `${msg}. Review it and move the date, or fix the code and drop it`;
  console.warn(`WARNING ${msg}. scripts/test-all.sh fails on it; deploys don't`);
  return null;
}
