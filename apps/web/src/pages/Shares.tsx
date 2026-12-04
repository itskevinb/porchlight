import { useEffect, useState } from "react";
import { useCameras, useData } from "../api";
import { BackButton } from "../components/Nav";
import { Group, Row } from "../components/SettingsUi";
import { Link, goBack } from "../router";
import { shareNote, shares, shareState, type Share } from "../shares";
import { useAction } from "../useAction";

// Settings → Shared links (admins): links to a moment's clip or snapshot that work without an account. Active ones
// first, with Turn off; then the last 30 days of expired and turned-off ones.

export function SharesPage() {
  const list = useData("shares", shares.list, 30_000);
  const cameras = useCameras();
  const [confirm, setConfirm] = useState<string | null>(null);
  const { busyWith, error, run } = useAction();
  useEffect(() => void (document.title = "Shared links · Porchlight"), []);
  useEffect(() => {
    if (!confirm) return;
    const t = setTimeout(() => setConfirm(null), 6000);
    return () => clearTimeout(t);
  }, [confirm]);

  const all = list.data ?? [];
  const active = all.filter((s) => shareState(s) === "active");
  const recent = all.filter((s) => shareState(s) !== "active");
  const cam = (id: string) => cameras.find((c) => c.id === id)?.name ?? id;
  const detail = (s: Share) =>
    [`${s.kind === "clip" ? "Clip" : "Snapshot"} · ${cam(s.camera)}`, `by ${s.createdBy.name}`, s.views ? `opened ${s.views}×` : "not opened yet"].join(" · ");

  const revoke = (s: Share) =>
    run(async () => {
      await shares.revoke(s.id);
      setConfirm(null);
      list.reload();
    }, s.id);

  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Settings" onClick={() => goBack("/settings")} />
        <div className="bar-title center">
          <div className="title">Shared links</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>
      {error && <p className="settings-banner error" role="alert">{error}</p>}
      {!list.data && <p className="hint settings-loading">{list.error ? `Can't load them: ${list.error}` : "Loading…"}</p>}
      {list.data && (
        <>
          <Group title="Working now" footer="Anyone with one of these links can open it without an account. Turning one off works at once. Make a link from a moment (Share a link).">
            {active.length === 0 && <Row label="No links working now" />}
            {active.map((s) => (
              <Row
                key={s.id}
                label={<Link href={`/moments/${encodeURIComponent(s.momentId)}`}>{s.title}</Link>}
                detail={`${detail(s)} · ${shareNote(s)}`}
                control={
                  <button
                    type="button"
                    className="row-action danger"
                    disabled={busyWith === s.id}
                    onClick={() => (confirm === s.id ? revoke(s) : setConfirm(s.id))}
                  >
                    {busyWith === s.id ? "Turning off…" : confirm === s.id ? "Tap to confirm" : "Turn off"}
                  </button>
                }
              />
            ))}
          </Group>
          {recent.length > 0 && (
            <Group title="Recent" footer="Expired and turned-off links stay listed for 30 days. They no longer open.">
              {recent.map((s) => (
                <Row key={s.id} label={s.title} detail={`${detail(s)} · ${shareNote(s)}`} value={shareState(s) === "revoked" ? "Off" : "Expired"} />
              ))}
            </Group>
          )}
        </>
      )}
    </div>
  );
}
