import type { NextFunction, Request, Response } from "express";

// Security headers on every response, so an install with no reverse proxy in front still gets them (a proxy that only
// adds missing headers, like the reference install's Caddy, leaves these alone).
//
// The policy allows only this app's own files: scripts, styles (plus inline style attributes, which React and
// go2rtc's player set), images and video from here, blob: and data: for the player, QR codes and the built-in fonts,
// and the live view's WebSocket to the same host. Checked page by page in a browser (2026-10-17). Either way the browser
// reports what the policy stops to /api/csp-report (one log line each); `reportOnly` sends it as
// Content-Security-Policy-Report-Only, for trying it on a live install before enforcing.

export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob: data:", // data: = the HLS master playlist go2rtc's player builds (Safari away from home)
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "font-src 'self' data:", // the app's fonts are built in as data: URLs
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export function securityHeaders(o: { reportOnly?: boolean } = {}) {
  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader(o.reportOnly ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy", `${CSP}; report-uri /api/csp-report`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=31536000");
    next();
  };
}
