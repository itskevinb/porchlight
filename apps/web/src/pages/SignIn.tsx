import { useEffect, useRef, useState, type FormEvent } from "react";
import { navigate } from "../router";
import { useAction } from "../useAction";
import { http } from "../http";
import { passkeysPossible, publicHost, signInWithPasskey, signInWithPassword, siteAnswered } from "../auth";
import { Icon } from "../components/Icon";
import { SourceNotice } from "../components/SourceNotice";

// Face ID first (on the HTTPS address); name + password + authenticator code as the backup, and the only way in on
// the plain LAN address, where browsers don't allow passkeys.

export function SignInPage() {
  const [firstRun, setFirstRun] = useState(false);
  useEffect(() => {
    fetch("/api/auth/first-run")
      .then((r) => (r.ok ? r.json() : { needed: false }))
      .then((r: { needed: boolean }) => setFirstRun(r.needed), () => {});
  }, []);
  return firstRun ? <FirstRun /> : <SignIn />;
}

/** A new install with no accounts: the setup code from the log makes the first admin, then the usual setup page. */
function FirstRun() {
  const [code, setCode] = useState("");
  const [display, setDisplay] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = display.toLowerCase().normalize("NFKD").replace(/[^a-z0-9._-]+/g, "").slice(0, 32);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const data = await http<{ token?: string }>("/api/auth/first-run", { method: "POST", body: { code, name, display: display.trim() } });
      if (!data.token) throw new Error("Porchlight answered 200");
      navigate(`/setup/${encodeURIComponent(data.token)}`, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page auth-page">
      <div className="auth-card">
        <div className="brand auth-brand">
          <Icon name="logo" size={30} color="var(--accent)" />
          <span>Set up</span>
        </div>
        <p className="hint auth-hint">
          No one has an account here yet. The setup code is in the server's log (<code>docker compose logs app</code>),
          so only whoever installed it can make the first admin.
        </p>
        <form className="auth-form" onSubmit={submit}>
          <label>
            Setup code
            <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} autoCapitalize="characters" autoCorrect="off" spellCheck={false} placeholder="XXXX-XXXX" required />
          </label>
          <label>
            Your name
            <input value={display} onChange={(e) => setDisplay(e.target.value)} autoComplete="name" required />
          </label>
          {name && <p className="hint">You'll sign in as <b>{name}</b>.</p>}
          <button type="submit" className="primary-button auth-main" disabled={busy || name.length < 2 || code.replace(/[^A-Z0-9]/g, "").length !== 8}>
            {busy ? "Checking…" : "Create the admin account"}
          </button>
        </form>
        {error && <p className="auth-error" role="alert">{error}</p>}
      </div>
      <SourceNotice />
    </div>
  );
}

function SignIn() {
  const [canPasskey, setCanPasskey] = useState(passkeysPossible);
  const [mode, setMode] = useState<"passkey" | "password">(canPasskey ? "passkey" : "password");
  const typed = useRef(false);
  // The site answer may land after the first render (or after a retry, if the server was restarting): offer passkeys
  // once the server says they work on this address, and lead with them only if nothing has been typed yet.
  useEffect(() => {
    let live = true;
    siteAnswered(() => live).then(() => {
      if (!live || !passkeysPossible()) return;
      setCanPasskey(true);
      setMode((m) => (typed.current ? m : "passkey"));
    });
    return () => {
      live = false;
    };
  }, []);
  const { busy, error, run } = useAction({ quietCancel: true }); // the passkey sheet dismissed: not worth an error
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");

  function submit(e: FormEvent) {
    e.preventDefault();
    run(() => signInWithPassword(name, password, code));
  }

  return (
    <div className="page auth-page">
      <div className="auth-card">
        <div className="brand auth-brand">
          <Icon name="logo" size={30} color="var(--accent)" />
          <span>Porchlight</span>
        </div>

        {mode === "passkey" ? (
          <>
            <button type="button" className="primary-button auth-main" onClick={() => run(signInWithPasskey)} disabled={busy}>
              {busy ? "Waiting for Face ID…" : "Sign in with passkey"}
            </button>
            <button type="button" className="link-button" onClick={() => setMode("password")}>
              Use password and code instead
            </button>
          </>
        ) : (
          <form className="auth-form" onSubmit={submit} onInput={() => (typed.current = true)}>
            <label>
              Name
              <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} required />
            </label>
            <label>
              Password
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
            </label>
            <label>
              Code from your authenticator
              <input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" placeholder="6 digits" required />
            </label>
            <button type="submit" className="primary-button auth-main" disabled={busy || code.length !== 6}>
              {busy ? "Checking…" : "Sign in"}
            </button>
            {canPasskey && (
              <button type="button" className="link-button" onClick={() => setMode("passkey")}>
                Use a passkey instead
              </button>
            )}
          </form>
        )}

        {error && <p className="auth-error" role="alert">{error}</p>}
        {!canPasskey && <p className="hint auth-hint">Passkeys work on {publicHost() ?? "Porchlight's HTTPS address"}. On this address, use your password and code.</p>}
      </div>
      <SourceNotice />
    </div>
  );
}
