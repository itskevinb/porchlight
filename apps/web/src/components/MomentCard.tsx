import { media, type Moment } from "../api";
import { clock, dayLabel, duration, hushNote, isHushed } from "../format";
import { Link } from "../router";
import { Icon } from "./Icon";

/** One moment in a list: thumbnail, title, camera · time · length, Claude's description (or the hush note). */
/** In select mode (Moments → Select, admins) the card is a check box instead of a link. */
export interface CardSelect {
  checked: boolean;
  disabled?: boolean; // still happening: can't be deleted yet
  toggle: () => void;
}

export function MomentCard({ m, withDay = false, select }: { m: Moment; withDay?: boolean; select?: CardSelect }) {
  const cls = `${isHushed(m) ? "moment-card hushed" : "moment-card"}${select ? " selecting" : ""}${select?.checked ? " selected" : ""}`;
  if (select)
    return (
      <button type="button" className={cls} role="checkbox" aria-checked={select.checked} disabled={select.disabled} onClick={select.toggle}>
        <span className="select-mark" aria-hidden="true">{select.checked ? <Icon name="check" size={16} color="var(--bg)" /> : null}</span>
        <Body m={m} withDay={withDay} />
      </button>
    );
  return (
    <Link href={`/moments/${encodeURIComponent(m.id)}`} className={cls}>
      <Body m={m} withDay={withDay} />
    </Link>
  );
}

function Body({ m, withDay }: { m: Moment; withDay: boolean }) {
  return (
    <>
      <span className="thumb">
        <img src={media.thumb(m.id)} alt="" loading="lazy" />
        {!m.reviewed && <span className="unseen" aria-label="Not seen yet" />}
      </span>
      <span className="stack">
        <span className="card-title">
          {m.unusual && <span className="badge-unusual" title={m.unusual.why}>Unusual</span>}
          {m.title}
        </span>
        <span className="muted small">
          {m.cameraName} · {withDay && `${dayLabel(m.start)} `}
          <span className="mono">{clock(m.start)}</span>
          {" · "}
          {m.end === null ? "happening now" : duration(m.end - m.start)}
        </span>
        {isHushed(m) ? (
          <span className="hush-note">{hushNote(m)}</span>
        ) : (
          m.verdict?.description && <span className="card-desc">{m.verdict.description}</span>
        )}
      </span>
    </>
  );
}
