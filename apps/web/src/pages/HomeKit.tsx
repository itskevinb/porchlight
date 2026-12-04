import QRCode from "qrcode";
import { useEffect, useState } from "react";
import { homekit, useData } from "../api";
import { BackButton } from "../components/Nav";
import { Group, Row } from "../components/SettingsUi";
import { goBack } from "../router";
import { useAction } from "../useAction";

// One camera shared with Apple Home (admins): is it added, the setup code + QR to add it, reset pairing, its name.

export function HomeKitPage({ id }: { id: string }) {
  const list = useData("homekit", homekit.list, 10_000);
  const c = list.data?.find((x) => x.id === id);
  const [qr, setQr] = useState<string | null>(null);
  const [name, setName] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const { busyWith: busy, error, run: act } = useAction();
  useEffect(() => void (document.title = "Apple Home · Porchlight"), []);
  useEffect(() => {
    if (!c?.setupUri) return setQr(null);
    QRCode.toDataURL(c.setupUri, { margin: 1, width: 220 }).then(setQr, () => setQr(null));
  }, [c?.setupUri]);

  function run(what: string, fn: () => Promise<unknown>, done: string) {
    setNote(null);
    return act(async () => {
      await fn();
      setNote(done);
      list.reload();
    }, what).finally(() => setConfirm(false));
  }

  const typed = (name ?? c?.name ?? "").trim();
  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Settings" onClick={() => goBack("/settings")} />
        <div className="bar-title center">
          <div className="title">{c?.camera?.name ?? c?.name ?? "Apple Home"}</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>
      {error && <p className="settings-banner error" role="alert">{error}</p>}
      {busy && <p className="settings-banner">{busy === "reset" ? "Resetting… cameras blink for a few seconds while the stream core restarts." : "Renaming… cameras blink for a few seconds."}</p>}
      {!busy && note && <p className="settings-banner">{note}</p>}
      {!c && <p className="hint settings-loading">{list.error ? `Can't load it: ${list.error}` : "Loading…"}</p>}
      {c && c.paired > 0 && (
        <>
          <Group footer="If it shows No Response in the Home app, or you removed it there and it won't come back, reset pairing and add it again with the same code (it comes back as a new accessory, so Home forgets its old name and room).">
            <Row label="Added to Apple Home" detail={`Paired with ${c.paired} Apple device${c.paired === 1 ? "" : "s"}`} value={c.connected ? `${c.connected} watching` : undefined} />
          </Group>
          <Group footer="Forgets every Apple device paired with this camera and gives it a new accessory id. Remove it from the Home app first if it's still there.">
            {confirm ? (
              <Row label="Reset pairing now" tone="danger" disabled={!!busy} onClick={() => run("reset", () => homekit.reset(c.id), "Ready to add again: scan the code below in the Home app.")} />
            ) : (
              <Row label="Reset pairing" tone="danger" disabled={!!busy} onClick={() => setConfirm(true)} />
            )}
          </Group>
        </>
      )}
      {c && c.paired === 0 && (
        <Group title="Add to Apple Home" footer="In the Home app: + → Add Accessory, then scan this code (or tap More options and pick the camera, then type the code). The Home app may warn it's an uncertified accessory: Add Anyway.">
          <div className="homekit-code">
            {qr && <img className="auth-qr" src={qr} alt="HomeKit setup code to scan" />}
            {c.setupCode && <div className="homekit-digits">{c.setupCode}</div>}
          </div>
        </Group>
      )}
      {c && (
        <Group title="Name" footer={c.paired ? "Apple Home keeps the name it was added with; this one shows when it's added again." : "The name the Home app offers when you add it."}>
          <label className="row row-field">
            <span className="row-label">Name</span>
            <input value={name ?? c.name} maxLength={40} onChange={(e) => setName(e.target.value)} />
          </label>
          {typed !== c.name && (
            <Row label="Save name" tone="accent" disabled={!!busy || !typed} onClick={() => run("name", () => homekit.rename(c.id, typed), "Name saved.").then((ok) => ok && setName(null))} />
          )}
        </Group>
      )}
    </div>
  );
}
