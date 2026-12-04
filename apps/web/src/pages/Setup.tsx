import { useEffect, useState, type FormEvent } from "react";
import QRCode from "qrcode";
import { addPasskey, finishInvite, getInvite, passkeysPossible, type Invite } from "../auth";
import { Icon } from "../components/Icon";
import { SourceNotice } from "../components/SourceNotice";
import { navigate } from "../router";

// An invite link (/setup/<token>): choose a password, add Porchlight to an authenticator app, then (on the HTTPS
// address) a passkey so later sign-ins are just Face ID. Also how a forgotten password is reset.

export function SetupPage({ token }: { token: string }) {
  const [invite, setInvite] = useState<Invite | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<"password" | "passkey" | "done">("password");

  useEffect(() => {
    document.title = "Set up · Porchlight";
    getInvite(token).then(
      (i) => {
        setInvite(i);
        QRCode.toDataURL(i.totpUri, { margin: 1, width: 220 }).then(setQr, () => setQr(null));
      },
      (e: Error) => setError(e.message),
    );
  }, [token]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const me = await finishInvite(token, password, code);
      setStep(passkeysPossible(me.passkeysHere) ? "passkey" : "done");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function passkey() {
    setBusy(true);
    setError(null);
    try {
      await addPasskey();
      setStep("done");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(/NotAllowedError|cancel|abort/i.test(msg) ? null : msg);
    } finally {
      setBusy(false);
    }
  }

  const open = () => navigate("/", { replace: true });

  return (
    <div className="page auth-page">
      <div className="auth-card">
        <div className="brand auth-brand">
          <Icon name="logo" size={30} color="var(--accent)" />
          <span>Porchlight</span>
        </div>
        {!invite && !error && <p className="hint">Loading…</p>}
        {!invite && error && <p className="auth-error">{error}</p>}

        {invite && step === "password" && (
          <form className="auth-form" onSubmit={submit}>
            <h1 className="auth-title">Hi {invite.display}</h1>
            <p className="hint">Your sign-in name is <b>{invite.name}</b>.</p>
            <label>
              1. Choose a password (10+ characters)
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" minLength={10} required />
            </label>
            <div className="auth-step">
              <span>2. Add Porchlight to an authenticator app (Passwords on iPhone, Google Authenticator, 1Password…)</span>
              <a className="ghost-button" href={invite.totpUri}>Add to an app on this phone</a>
              {qr && <img className="auth-qr" src={qr} alt="QR code for the authenticator app" />}
              <span className="hint">
                Or type this key: <code className="auth-secret">{invite.totpSecret.replace(/(.{4})/g, "$1 ").trim()}</code>
              </span>
            </div>
            <label>
              3. Enter the 6-digit code it shows
              <input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" placeholder="6 digits" required />
            </label>
            <button type="submit" className="primary-button auth-main" disabled={busy || password.length < 10 || code.length !== 6}>
              {busy ? "Saving…" : "Finish"}
            </button>
          </form>
        )}

        {step === "passkey" && (
          <div className="auth-form">
            <h1 className="auth-title">Add a passkey?</h1>
            <p className="hint">Next time you just look at your phone to sign in. The password and code stay as a backup.</p>
            <button type="button" className="primary-button auth-main" onClick={passkey} disabled={busy}>
              {busy ? "Waiting for Face ID…" : "Add a passkey"}
            </button>
            <button type="button" className="link-button" onClick={open}>
              Not now
            </button>
          </div>
        )}

        {step === "done" && (
          <div className="auth-form">
            <h1 className="auth-title">You're in</h1>
            <p className="hint">This device stays signed in for 90 days, renewed every time you use it.</p>
            <button type="button" className="primary-button auth-main" onClick={open}>
              Open Porchlight
            </button>
          </div>
        )}

        {invite && error && <p className="auth-error" role="alert">{error}</p>}
      </div>
      <SourceNotice />
    </div>
  );
}
