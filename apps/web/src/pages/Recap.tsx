import { useEffect, useState } from "react";
import { media, recap, useData, type RecapMoment } from "../api";
import { BackButton } from "../components/Nav";
import { clock, duration } from "../format";
import { goBack, Link, navigate, useQuery } from "../router";
import { DAY, dayHeading, recapChips, shiftDay, todayIn } from "../recapDays";

// The daily recap (/recap?day=YYYY-MM-DD): the evening push's line at the top, then the day as a timeline, oldest
// first. Days are the house's (the server's time zone), so prev/next walk calendar days in it.

export function RecapPage() {
  const query = useQuery();
  const asked = new URLSearchParams(query).get("day");
  const day = asked && DAY.test(asked) ? asked : undefined;
  const { data, error } = useData(`recap:${day ?? "today"}`, () => recap.day(day));
  const [camera, setCamera] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Recap · Porchlight";
  }, []);
  useEffect(() => setCamera(null), [day]);

  const today = data ? todayIn(data.timeZone) : undefined;
  const shown = data && (!day || data.day === day) ? data : undefined;
  const go = (n: number) => shown && navigate(`/recap?day=${shiftDay(shown.day, n)}`, { replace: true });
  const rows = shown ? shown.moments.filter((m) => !camera || m.cameraId === camera) : [];

  return (
    <div className="page recap-page">
      <header className="bar">
        <BackButton label="Back" onClick={() => goBack("/moments")} />
        <div className="bar-title center">
          <div className="title">{shown && today ? dayHeading(shown.day, today) : "Recap"}</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>

      <div className="moments-header">
        <div className="row-between" role="group" aria-label="Day">
          <button type="button" className="ghost-button" onClick={() => go(-1)} disabled={!shown}>
            Earlier
          </button>
          <button type="button" className="ghost-button" onClick={() => go(1)} disabled={!shown || !today || shown.day >= today}>
            Later
          </button>
        </div>
        {error && <p className="hint error-text">Can't load the recap: {error}</p>}
        {!error && !shown && <p className="hint">Loading…</p>}
        {shown && <p className="recap-line">{shown.line}</p>}
        {shown && shown.who.length > 0 && <p className="hint">Seen: {shown.who.join(", ")}</p>}
        {shown && (
          <div className="chips">
            {recapChips(shown.counts).map((c) => (
              <span key={c.label} className={c.quiet ? "chip chip-hushed" : "chip"}>
                <b>{c.n}</b> {c.label}
              </span>
            ))}
          </div>
        )}
        {shown && shown.cameras.length > 1 && (
          <div className="filters" role="group" aria-label="Camera">
            <button type="button" className="filter" aria-pressed={!camera} onClick={() => setCamera(null)}>
              All
            </button>
            {shown.cameras.map((c) => (
              <button key={c.id} type="button" className="filter" aria-pressed={camera === c.id} onClick={() => setCamera(camera === c.id ? null : c.id)}>
                {c.name} {c.moments}
              </button>
            ))}
          </div>
        )}
      </div>
      {shown && (
        <>
          <section className="moment-list" aria-label="The day, oldest first">
            {rows.length === 0 && <p className="hint">{shown.counts.moments ? "Nothing on this camera that day." : "Nothing was seen that day, or it's older than what's kept (two weeks)."}</p>}
            {rows.map((m) => (
              <RecapRow key={m.id} m={m} />
            ))}
          </section>
          {shown.counts.hushed > 0 && <p className="hint">Hushed moments are listed, dimmed, and left out of the counts: Claude judged them not real.</p>}
        </>
      )}
    </div>
  );
}

function RecapRow({ m }: { m: RecapMoment }) {
  const note = m.delivery?.description || m.unusual?.why;
  return (
    <Link href={`/moments/${encodeURIComponent(m.id)}`} className={m.hushed ? "moment-card hushed" : "moment-card"}>
      <span className="thumb">
        <img src={media.thumb(m.id)} alt="" loading="lazy" />
      </span>
      <span className="stack">
        <span className="card-title">{m.title}</span>
        <span className="muted small">
          <span className="mono">{clock(m.start)}</span> · {m.cameraName} · {m.end === null ? "happening now" : duration(m.end - m.start)}
        </span>
        {m.hushed ? <span className="hush-note">Hushed</span> : note && <span className="card-desc">{m.unusual && !m.delivery ? `Unusual: ${note}` : note}</span>}
      </span>
    </Link>
  );
}
