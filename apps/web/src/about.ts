import { useEffect, useState } from "react";

// This build's version and the address of its source code (AGPL-3.0 section 13: everyone using Porchlight over the
// network can get the source of what they use). The server reads them at run time (apps/server/src/about.ts), so a
// modified build only has to set PORCHLIGHT_SOURCE_URL on its app container; GET /api/about is open like this page.

/** Shown until /api/about answers (and if it can't): the public repository. */
export const PUBLIC_SOURCE = "https://github.com/itskevinb/porchlight";
/** The licences of the libraries, fonts and icon bundled into this app (vite.config.ts writes it next to index.html). */
export const LICENCES_URL = "/licenses.md";

export interface About {
  version: string | null;
  source: string;
}

let cached: Promise<About> | null = null;

/** GET /api/about once per page load; never rejects (a failure keeps the public repository). */
export function loadAbout(get: typeof fetch = (...a) => fetch(...a)): Promise<About> {
  cached ??= get("/api/about", { headers: { accept: "application/json" } })
    .then((r) => (r.ok ? r.json() : null))
    .then((d: Partial<About> | null) => ({
      version: typeof d?.version === "string" ? d.version : null,
      source: typeof d?.source === "string" && /^https?:\/\//.test(d.source) ? d.source : PUBLIC_SOURCE,
    }))
    .catch(() => ({ version: null, source: PUBLIC_SOURCE }));
  return cached;
}

/** For tests: forget the cached answer. */
export function resetAbout() {
  cached = null;
}

export function useAbout(): About {
  const [about, setAbout] = useState<About>({ version: null, source: PUBLIC_SOURCE });
  useEffect(() => {
    let live = true;
    loadAbout().then((a) => live && setAbout(a));
    return () => {
      live = false;
    };
  }, []);
  return about;
}
