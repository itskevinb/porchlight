// Where this build's source code is (AGPL-3.0 section 13: everyone who uses Porchlight over the network, signed in or
// opening a shared link, can get the source of the version they're using). Read at run time from the environment: the
// release image bakes in its tag and exact tree (public/workflows/ci.yml build args -> Dockerfile ENV), and anyone
// running a modified build sets PORCHLIGHT_SOURCE_URL on the app container to point at their own source. Unset, the
// public repository. The web app gets the same values from GET /api/about (open, like the web shell), the share page
// directly.

export const PUBLIC_SOURCE = "https://github.com/itskevinb/porchlight";

export interface AboutBuild {
  version: string | null;
  source: string;
}

/** The build's version (a release tag) and the address of its source: an http(s) URL without any login in it (a token
 * in a fork's URL must never be shown on the sign-in or share pages), else the public repository. */
export function aboutBuild(env: Record<string, string | undefined> = process.env): AboutBuild {
  const version = env.PORCHLIGHT_VERSION?.trim() || null;
  const raw = env.PORCHLIGHT_SOURCE_URL?.trim();
  let source = PUBLIC_SOURCE;
  if (raw) {
    try {
      const u = new URL(raw);
      if (u.protocol === "https:" || u.protocol === "http:") {
        u.username = "";
        u.password = "";
        source = u.href;
      }
    } catch {
      // not a URL: keep the public repository
    }
  }
  return { version: version && /^[\w.+-]{1,64}$/.test(version) ? version : null, source };
}
