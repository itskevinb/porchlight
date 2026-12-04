import { LICENCES_URL, useAbout, type About } from "../about";

/** The AGPL-3.0 notice with a link to the running build's source code, and the bundled libraries' licences. On the
 * sign-in, first-run and invite pages and at the bottom of Settings; the share page has its own (server-rendered,
 * apps/server/src/shares.ts). */
export function SourceNotice() {
  return <SourceNoticeView about={useAbout()} />;
}

export function SourceNoticeView({ about }: { about: About }) {
  return (
    <p className="source-notice">
      Porchlight{about.version ? ` ${about.version}` : ""} is free software under the{" "}
      <a href="https://www.gnu.org/licenses/agpl-3.0.html" target="_blank" rel="noopener noreferrer">GNU AGPL v3</a>
      {" · "}
      <a href={about.source} target="_blank" rel="noopener noreferrer">Source code</a>
      {" · "}
      <a href={LICENCES_URL} target="_blank" rel="noopener">Licences</a>
    </p>
  );
}
