import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";

// Five routes don't need a router library: history.pushState plus a store React can subscribe to.

export type Route =
  | { page: "now" }
  | { page: "camera"; id: string }
  | { page: "zones"; id: string }
  | { page: "moments" }
  | { page: "moment"; id: string }
  | { page: "ask" }
  | { page: "playback" }
  | { page: "recap" }
  | { page: "settings" }
  | { page: "person"; id: string }
  | { page: "location" }
  | { page: "cameraSetup"; id: string }
  | { page: "install" }
  | { page: "faces" }
  | { page: "facePerson"; id: string }
  | { page: "watch"; id: string }
  | { page: "aim"; id: string }
  | { page: "health" }
  | { page: "ignoreSuggestion"; id: string }
  | { page: "homekit"; id: string }
  | { page: "shares" }
  | { page: "audit" }
  | { page: "offsite" }
  | { page: "api" }
  | { page: "setup"; token: string }
  | { page: "missing" };

export function parse(pathname: string): Route {
  let parts: string[];
  try {
    parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return { page: "missing" }; // a malformed %-escape (/camera/%E0%A4%A) is a page that isn't there, not a crash
  }
  if (parts.length === 0) return { page: "now" };
  if (parts[0] === "camera" && parts.length === 2) return { page: "camera", id: parts[1] };
  if (parts[0] === "camera" && parts.length === 3 && parts[2] === "zones") return { page: "zones", id: parts[1] };
  if (parts[0] === "moments" && parts.length === 1) return { page: "moments" };
  if (parts[0] === "moments" && parts.length === 2) return { page: "moment", id: parts[1] };
  if (parts[0] === "ask" && parts.length === 1) return { page: "ask" };
  if (parts[0] === "playback" && parts.length === 1) return { page: "playback" };
  if (parts[0] === "recap" && parts.length === 1) return { page: "recap" };
  if ((parts[0] === "settings" || parts[0] === "account") && parts.length === 1) return { page: "settings" };
  if (parts[0] === "settings" && parts[1] === "people" && parts.length === 3) return { page: "person", id: parts[2] };
  if (parts[0] === "settings" && parts[1] === "location" && parts.length === 2) return { page: "location" };
  if (parts[0] === "settings" && parts[1] === "install" && parts.length === 2) return { page: "install" };
  if (parts[0] === "settings" && parts[1] === "faces" && parts.length === 2) return { page: "faces" };
  if (parts[0] === "settings" && parts[1] === "audit" && parts.length === 2) return { page: "audit" };
  if (parts[0] === "settings" && parts[1] === "faces" && parts.length === 3) return { page: "facePerson", id: parts[2] };
  if (parts[0] === "settings" && parts[1] === "aim" && parts.length === 3) return { page: "aim", id: parts[2] };
  if (parts[0] === "settings" && parts[1] === "health" && parts.length === 2) return { page: "health" };
  if (parts[0] === "settings" && parts[1] === "ignore" && parts.length === 3) return { page: "ignoreSuggestion", id: parts[2] };
  if (parts[0] === "settings" && parts[1] === "homekit" && parts.length === 3) return { page: "homekit", id: parts[2] };
  if (parts[0] === "settings" && parts[1] === "offsite" && parts.length === 2) return { page: "offsite" };
  if (parts[0] === "settings" && parts[1] === "alerts" && parts.length === 3) return { page: "watch", id: parts[2] };
  if (parts[0] === "settings" && parts[1] === "cameras" && parts.length === 3) return { page: "cameraSetup", id: parts[2] };
  if (parts[0] === "settings" && parts[1] === "shares" && parts.length === 2) return { page: "shares" };
  if (parts[0] === "settings" && parts[1] === "api" && parts.length === 2) return { page: "api" };
  if (parts[0] === "setup" && parts.length === 2) return { page: "setup", token: parts[1] };
  return { page: "missing" };
}

const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
window.addEventListener("popstate", emit);

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function usePath(): string {
  return useSyncExternalStore(subscribe, () => location.pathname);
}

/** The query string, so a page can follow `?…` changes on the same path (the Moments tab tapped while a chip's list is open). */
export function useQuery(): string {
  return useSyncExternalStore(subscribe, () => location.search);
}

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (to === location.pathname + location.search) return;
  // `depth` lets Back buttons know whether there's an in-app page to go back to (vs. arriving from a notification).
  const depth = ((history.state as { depth?: number } | null)?.depth ?? 0) + (opts.replace ? 0 : 1);
  if (opts.replace) history.replaceState({ depth }, "", to);
  else history.pushState({ depth }, "", to);
  window.scrollTo(0, 0);
  emit();
}

/** Back to the previous in-app page, or to `fallback` when this page was opened directly. */
export function goBack(fallback: string) {
  if (((history.state as { depth?: number } | null)?.depth ?? 0) > 0) history.back();
  else navigate(fallback, { replace: true });
}

export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  function click(e: MouseEvent<HTMLAnchorElement>) {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(href);
  }
  return <a href={href} onClick={click} {...rest} />;
}
