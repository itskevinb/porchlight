import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

// In dev, the Porchlight server (npm run dev:server, :8090) answers /api and /go2rtc, the same as in production.
const server = process.env.PORCHLIGHT_SERVER ?? "http://localhost:8090";

/** The licences of everything bundled into the app, served as /licenses.md: Vite writes each npm package's own
 * licence file (MIT, OFL-1.1 for the fonts...); then the icons drawn in Icon.tsx and the app icons, which are not npm
 * packages (the lantern: IconOven, MIT; settings and history: Lucide, ISC), and the full Apache-2.0 text, since hls.js's file only points at it and section 4(a)
 * asks us to hand it on. The source link itself is in the app, read at run time (apps/server/src/about.ts). */
export const LICENCES = "licenses.md";
function licenceText(): Plugin {
  return {
    name: "porchlight-licences",
    apply: "build",
    writeBundle(out) {
      const file = path.join(out.dir ?? "dist", LICENCES);
      const md = readFileSync(file, "utf8");
      const head =
        "Porchlight is licensed under the GNU Affero General Public License v3.0. The \"Source code\" link at the bottom " +
        "of Settings and on the sign-in page leads to the source of the version you are using.\n\n";
      const text = (f: string) => readFileSync(path.join(import.meta.dirname, "licenses", f), "utf8");
      const icon =
        `\n## Lantern icon (IconOven camping-lantern, recoloured, with a flame and halo added) (MIT)\n\n\`\`\`\n${text("IconOven-MIT.txt")}\`\`\`\n` +
        `\n## Settings and history icons (Lucide "settings" and "history", lucide.dev; not among Lucide's Feather-derived icons) (ISC)\n\n\`\`\`\n${text("Lucide-ISC.txt")}\`\`\`\n`;
      const apache = /\(Apache-2\.0\)/.test(md) ? `\n## Apache License 2.0 (full text)\n\n\`\`\`\n${text("Apache-2.0.txt")}\`\`\`\n` : "";
      const at = md.indexOf("\n\n") + 2; // after the "# Licenses" title
      writeFileSync(file, md.slice(0, at) + head + md.slice(at) + icon + apache);
    },
  };
}

export default defineConfig({
  plugins: [react(), licenceText()],
  server: {
    host: true,
    proxy: {
      "/api": server,
      "/healthz": server,
      "/go2rtc": { target: server, ws: true },
    },
  },
  build: { outDir: "dist", sourcemap: true, license: { fileName: LICENCES } },
});
