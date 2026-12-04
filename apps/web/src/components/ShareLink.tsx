import { useState } from "react";
import { hoursLabel, SHARE_HOURS, shareNote, shares, type Share, type ShareHours, type ShareKind } from "../shares";
import { useAction } from "../useAction";
import { Group, Row } from "./SettingsUi";

// Share a link (admins, Moment page): clip or snapshot, how long it works, then the link once with Copy. Anyone with
// the link can open it without an account until it expires or is turned off in Settings → Shared links.

export function ShareLinkSheet({ momentId, onClose }: { momentId: string; onClose: () => void }) {
  const [kind, setKind] = useState<ShareKind>("clip");
  const [hours, setHours] = useState<ShareHours>(24);
  const [made, setMade] = useState<{ share: Share; url: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const { busy, error, run } = useAction();

  const make = () => run(async () => setMade(await shares.create(momentId, kind, hours)));
  async function copy() {
    if (!made) return;
    try {
      await navigator.clipboard.writeText(made.url);
      setCopied(true);
    } catch {
      // no clipboard (plain-HTTP LAN address): the link is selectable in the box
    }
  }
  async function shareSheet() {
    if (!made) return;
    try {
      await navigator.share({ url: made.url });
    } catch {
      // dismissed
    }
  }

  return (
    <div className="sheet-backdrop" onClick={onClose} role="presentation">
      <div className="sheet" role="dialog" aria-modal="true" aria-label="Share a link" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <div>
            <div className="title">Share a link</div>
            <div className="muted small">Anyone with the link can watch it, no account needed, until it expires or you turn it off.</div>
          </div>
        </div>
        {error && <p className="settings-banner error" role="alert">{error}</p>}
        {!made ? (
          <>
            <div className="segmented" role="tablist" aria-label="What to share">
              {(["clip", "snapshot"] as const).map((k) => (
                <button key={k} type="button" role="tab" aria-selected={kind === k} onClick={() => setKind(k)}>
                  {k === "clip" ? "Clip" : "Snapshot"}
                </button>
              ))}
            </div>
            <div className="segmented" role="tablist" aria-label="Works for" style={{ gridTemplateColumns: `repeat(${SHARE_HOURS.length}, 1fr)` }}>
              {SHARE_HOURS.map((h) => (
                <button key={h} type="button" role="tab" aria-selected={hours === h} onClick={() => setHours(h)}>
                  {hoursLabel(h)}
                </button>
              ))}
            </div>
            <Group>
              <Row label={busy ? "Making the link…" : "Make link"} tone="accent" disabled={busy} onClick={make} />
              <Row label="Cancel" onClick={onClose} />
            </Group>
          </>
        ) : (
          <Group footer={`${shareNote(made.share)}. You'll see it once: copy it now. Turn it off any time in Settings → Shared links.`}>
            <label className="row row-field">
              <span className="row-label">Link</span>
              <input readOnly value={made.url} onFocus={(e) => e.currentTarget.select()} aria-label="Shared link" />
            </label>
            <Row label={copied ? "Copied" : "Copy link"} tone="accent" onClick={copy} />
            {typeof navigator.share === "function" && <Row label="Share…" onClick={shareSheet} />}
            <Row label="Done" onClick={onClose} />
          </Group>
        )}
      </div>
    </div>
  );
}
