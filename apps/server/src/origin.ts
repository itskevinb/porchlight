import type { IncomingMessage } from "node:http";

/**
 * "Did this request come from one of our own pages?" (HTTP-3, SEC-4). The session cookie is SameSite=Lax, and
 * SameSite counts every *.example.com app as the same site, so a page on any sibling could otherwise POST here or
 * open the live-view socket with the signed-in person's cookie. Browsers always send Origin on WebSockets and on
 * non-GET fetches and forms; it is ours when it is one of the configured addresses (auth.origins, publicUrl) or the
 * address the request itself was sent to (Host), which covers the plain-HTTP LAN address. No Origin at all is a
 * non-browser client (the phones' automations, peers' servers, curl), which carries no cookie of a person by accident.
 */
export function originCheck(configured: (string | undefined)[]): (req: IncomingMessage) => boolean {
  const ours = new Set<string>();
  for (const c of configured) {
    try {
      if (c) ours.add(new URL(c).origin);
    } catch {
      // not a URL: nothing to add
    }
  }
  return (req) => {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    if (ours.has(origin)) return true;
    try {
      const host = req.headers.host?.toLowerCase();
      return !!host && new URL(origin).host === host; // "null" (sandboxed frames, file://) throws: refused
    } catch {
      return false;
    }
  };
}
