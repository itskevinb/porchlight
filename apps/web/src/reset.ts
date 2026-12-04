// Everything the app keeps in memory about the signed-in person (cached lists, Ask's last answer, the last search).
// A module that keeps such state registers a reset here; auth.ts calls resetClientState() on sign-out (or a 401) and when
// a different person signs in, so the next account on a shared phone never sees the previous one's data.
// test/reset.test.ts fails if a module-level let/Map/Set in src isn't registered here or listed there with a reason.

const resets = new Set<() => void>();

export function registerReset(fn: () => void) {
  resets.add(fn);
}

export function resetClientState() {
  resets.forEach((fn) => fn());
}
