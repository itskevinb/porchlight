import { useEffect, useState } from "react";
import { useCameras } from "../api";
import { people, useAuth, type Person } from "../auth";
import { BackButton } from "../components/Nav";
import { CameraChoice, Group, Row, Switch } from "../components/SettingsUi";
import { goBack, navigate } from "../router";
import { useAction } from "../useAction";

// One person (admins): add someone, or change their cameras / admin, send a new setup link, remove them.

/** Share sheet on the phone, clipboard elsewhere. */
async function shareLink(link: string, who: string): Promise<string> {
  if (navigator.share) {
    try {
      await navigator.share({ title: "Porchlight", text: `Set up your Porchlight sign-in, ${who}:`, url: link });
      return "Shared";
    } catch {
      // dismissed: fall through to copy
    }
  }
  try {
    await navigator.clipboard.writeText(link);
    return "Link copied";
  } catch {
    return "Copy the link above";
  }
}

const signInName = (display: string) =>
  display
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9._-]+/g, "")
    .slice(0, 32);

export function PersonPage({ id }: { id: string }) {
  const isNew = id === "new";
  const auth = useAuth();
  const me = auth.kind === "in" ? auth.me : null;
  const cameras = useCameras();
  const [person, setPerson] = useState<Person | null>(null);
  const [display, setDisplay] = useState("");
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [admin, setAdmin] = useState(false);
  const [cams, setCams] = useState<string[] | null>(null);
  const [link, setLink] = useState<{ url: string; note?: string } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const { busy, error, setError, run: act } = useAction();
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    document.title = `${isNew ? "Add a person" : "Person"} · Porchlight`;
    if (isNew) return;
    people.list().then((list) => {
      const p = list.find((x) => x.id === id) ?? null;
      setPerson(p);
      if (p) {
        setAdmin(p.admin);
        setCams(p.cameras);
      }
    }, (e: Error) => setError(e.message));
  }, [id, isNew]);

  if (!me?.admin) return null;
  const self = person?.id === me.id;
  const dirty = !isNew && person && (admin !== person.admin || JSON.stringify(cams) !== JSON.stringify(person.cameras));
  const noCameras = !admin && cams !== null && cams.length === 0;

  const run = (fn: () => Promise<unknown>) => act(fn).finally(() => setConfirm(false));

  const back = () => goBack("/settings");
  const who = isNew ? display.trim() || name : (person?.display ?? "");

  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Settings" onClick={back} />
        <div className="bar-title center">
          <div className="title">{isNew ? "Add a person" : (person?.display ?? " ")}</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>

      {error && <p className="settings-banner error" role="alert">{error}</p>}

      {link ? (
        <Group title="Setup link" footer={`Send this to ${who}. It works once, for 72 hours: they choose a password, add the code to an authenticator, then a passkey.`}>
          <div className="row row-link">
            <code>{link.url}</code>
          </div>
          <Row label={link.note ?? "Share link"} tone="accent" onClick={async () => setLink({ ...link, note: await shareLink(link.url, who) })} />
          {isNew && <Row label="Done" onClick={() => navigate("/settings", { replace: true })} />}
        </Group>
      ) : null}

      {isNew && !link && (
        <Group title="Name" footer="They sign in with the sign-in name (or just Face ID once they add a passkey).">
          <label className="row row-field">
            <span className="row-label">Name</span>
            <input
              value={display}
              placeholder="Jo"
              autoFocus
              onChange={(e) => {
                setDisplay(e.target.value);
                if (!nameTouched) setName(signInName(e.target.value));
              }}
            />
          </label>
          <label className="row row-field">
            <span className="row-label">Sign-in name</span>
            <input
              value={name}
              placeholder="jo"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => {
                setNameTouched(true);
                setName(signInName(e.target.value));
              }}
            />
          </label>
        </Group>
      )}

      {(isNew ? !link : person) && (
        <>
          {!self && (
            <Group footer="Admins see every camera and manage people and zones.">
              <Row label="Admin" control={<Switch label="Admin" checked={admin} onChange={setAdmin} />} />
            </Group>
          )}

          {!admin && (
            <Group title="Cameras" footer={noCameras ? "Pick at least one camera." : "They only ever see these: live, recordings, moments, search and alerts."}>
              <CameraChoice value={cams} onChange={setCams} cameras={cameras} />
            </Group>
          )}

          {isNew ? (
            <div className="settings-actions">
              <button
                type="button"
                className="primary-button settings-primary"
                disabled={busy || name.length < 2 || noCameras}
                onClick={() =>
                  run(async () => {
                    const r = await people.add(name, display.trim() || name, admin, admin ? null : cams);
                    setLink({ url: r.link });
                  })
                }
              >
                {busy ? "Creating…" : "Create and get a setup link"}
              </button>
            </div>
          ) : (
            (dirty || saved) && (
              <div className="settings-actions">
                <button
                  type="button"
                  className="primary-button settings-primary"
                  disabled={busy || !dirty || noCameras}
                  onClick={() =>
                    run(async () => {
                      await people.update(person!.id, { admin, cameras: admin ? null : cams });
                      setPerson({ ...person!, admin, cameras: admin ? null : cams });
                      setSaved(true);
                    })
                  }
                >
                  {busy ? "Saving…" : dirty ? "Save changes" : "Saved"}
                </button>
              </div>
            )
          )}
        </>
      )}

      {!isNew && person && (
        <>
          <Group
            title="Sign-in"
            footer={person.ready ? `${person.passkeys} ${person.passkeys === 1 ? "passkey" : "passkeys"} · signed in on ${person.devices} ${person.devices === 1 ? "device" : "devices"}` : "Not set up yet."}
          >
            <Row
              label={person.ready ? "Reset sign-in" : "New setup link"}
              detail={person.ready ? "New password and code; signs out their devices" : undefined}
              tone="accent"
              disabled={busy}
              onClick={() => run(async () => setLink({ url: (await people.reset(person.id)).link }))}
            />
          </Group>
          {!self && (
            <Group>
              {confirm ? (
                <Row label={`Remove ${person.display} for good`} tone="danger" disabled={busy} onClick={() => run(async () => {
                  await people.remove(person.id);
                  navigate("/settings", { replace: true });
                })} />
              ) : (
                <Row label={`Remove ${person.display}`} tone="danger" onClick={() => setConfirm(true)} />
              )}
            </Group>
          )}
        </>
      )}
      {!isNew && !person && !error && <p className="hint settings-loading">Loading…</p>}
    </div>
  );
}
