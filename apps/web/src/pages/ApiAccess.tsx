import { useEffect, useState } from "react";
import { useData } from "../api";
import { apiKeys, haLine, keyState, type ApiKey } from "../apikeys";
import { BackButton } from "../components/Nav";
import { CheckRow, Group, Row, Switch } from "../components/SettingsUi";
import { lastUsed } from "../format";
import { goBack } from "../router";
import { useAction } from "../useAction";
import { inHouse } from "../zone";

// Settings → API and Home Assistant (admins): the Home Assistant link's state and its entities, and the API keys for
// /api/v1 (docs/api-design.md). Make a key (name, scopes, cameras, from outside the house or not, expiry), see it once,
// revoke.

const when = (t: number) => new Date(t * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric", ...inHouse() });

export function ApiAccessPage() {
  const s = useData("api-keys", apiKeys.get, 15_000);
  const [made, setMade] = useState<{ key: ApiKey; token: string } | null>(null);
  const [form, setForm] = useState<{ name: string; scopes: string[]; cameras: string[] | null; remote: boolean; expiresDays: number | null } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const { busy, busyWith, error, run } = useAction();
  useEffect(() => void (document.title = "API and Home Assistant · Porchlight"), []);

  const d = s.data;
  const phone = d?.phone;
  const savePhone = (id: string | null, hours: number) => run(async () => {
    await apiKeys.phone(id, hours);
    s.reload();
  });
  const ha = d?.status.homeAssistant ?? null;
  const camName = (id: string) => d?.cameras.find((c) => c.id === id)?.name ?? id;
  const working = (d?.keys ?? []).filter((k) => keyState(k) === "working");
  const old = (d?.keys ?? []).filter((k) => keyState(k) !== "working");
  const detail = (k: ApiKey) =>
    [
      `…${k.hint}`,
      k.scopes.join(", "),
      k.cameras ? k.cameras.map(camName).join(", ") : "All cameras",
      k.remote ? "also from outside" : "house network only",
      k.lastUsed ? `used ${lastUsed(k.lastUsed)}` : "not used yet",
      k.expires ? `until ${when(k.expires)}` : null,
    ]
      .filter(Boolean)
      .join(" · ");

  const make = () =>
    form &&
    run(async () => {
      setMade(await apiKeys.create({ ...form, name: form.name.trim() }));
      setForm(null);
      setCopied(false);
      s.reload();
    });
  const revoke = (k: ApiKey) =>
    run(async () => {
      await apiKeys.revoke(k.id);
      setConfirm(null);
      s.reload();
    }, k.id);
  async function copy() {
    try {
      await navigator.clipboard.writeText(made!.token);
      setCopied(true);
    } catch {
      // no clipboard on the plain-HTTP LAN address: the key is selectable in the box
    }
  }

  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Settings" onClick={() => goBack("/settings")} />
        <div className="bar-title center">
          <div className="title">API and Home Assistant</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>
      {error && <p className="settings-banner error" role="alert">{error}</p>}
      {!d && <p className="hint settings-loading">{s.error ? `Can't load it: ${s.error}` : "Loading…"}</p>}
      {d && (
        <>
          <Group
            title="Home Assistant"
            footer="Over MQTT, publish-only: who is at each camera (checked by Claude where Claude checks), arrivals, and camera health. Home Assistant can't change anything here, and phone alerts never go through it."
          >
            <Row label={haLine(ha)} />
            {ha?.entityIds?.slice(0, 40).map((id) => <Row key={id} label={<code>{id}</code>} />)}
          </Group>

          {d.status.api && phone && (
            <Group title="Phone for the API" footer="Keys with phone:read can see whether this phone is home. Changing phones clears the last confirmation. Location must be on in the app. Away mode only affects alerts.">
              <label className="row row-field">
                <span className="row-label">Phone</span>
                <select disabled={busy} value={phone.id ?? ""} onChange={e => savePhone(e.target.value || null, phone.hours)}>
                  <option value="">None</option>
                  {phone.devices.map(x => <option key={x.id} value={x.id}>{x.name} · {when(x.created)}</option>)}
                </select>
              </label>
              <label className="row row-field">
                <span className="row-label">Unknown after</span>
                <select disabled={busy} value={phone.hours} onChange={e => savePhone(phone.id, Number(e.target.value))}>
                  {Array.from({ length: 23 }, (_, i) => <option key={i} value={i + 2}>{i + 2} hours</option>)}
                </select>
              </label>
              {phone.id && <Row label={`Last check-in · ${phone.lastCheckIn ? lastUsed(phone.lastCheckIn) : "Never"}${phone.reporting ? "" : " · Not reporting"}`} />}
            </Group>
          )}

          {made && (
            <Group footer="You'll see this key once: copy it now. It works until you revoke it here.">
              <label className="row row-field">
                <span className="row-label">{made.key.name}</span>
                <input readOnly value={made.token} onFocus={(e) => e.currentTarget.select()} aria-label="API key" />
              </label>
              <Row label={copied ? "Copied" : "Copy key"} tone="accent" onClick={copy} />
              <Row label="Done" onClick={() => setMade(null)} />
            </Group>
          )}

          {!d.status.api && (
            <Group footer="Turn it on with api.enabled in the config.">
              <Row label="The API is off on this install" />
            </Group>
          )}

          {d.status.api && !form && (
            <Group
              title="API keys"
              footer={
                <>
                  For /api/v1 (<a href="/api/v1/openapi.json">OpenAPI</a>): send the key as <code>Authorization: Bearer</code>. Only its fingerprint is kept.
                </>
              }
            >
              {working.length === 0 && <Row label="No keys yet" />}
              {working.map((k) => (
                <Row
                  key={k.id}
                  label={k.name}
                  detail={detail(k)}
                  control={
                    <button type="button" className="row-action danger" disabled={busyWith === k.id} onClick={() => (confirm === k.id ? revoke(k) : setConfirm(k.id))}>
                      {busyWith === k.id ? "Revoking…" : confirm === k.id ? "Tap to confirm" : "Revoke"}
                    </button>
                  }
                />
              ))}
              <Row label="Make a key" tone="accent" onClick={() => setForm({ name: "", scopes: ["state:read"], cameras: null, remote: false, expiresDays: null })} />
            </Group>
          )}

          {d.status.api && form && (
            <>
              <Group title="New key">
                <label className="row row-field">
                  <span className="row-label">Name</span>
                  <input value={form.name} maxLength={40} placeholder="HomeHub" onChange={(e) => setForm({ ...form, name: e.target.value })} aria-label="Key name" />
                </label>
                <Row label="Works from outside the house" detail="Off: only from the house's network" control={<Switch checked={form.remote} label="Works from outside the house" onChange={(v) => setForm({ ...form, remote: v })} />} />
              </Group>
              <Group title="What it can do" footer="Indoor cameras give state only, whatever is picked: who is there and health, never pictures or moments. No key ever sees a name.">
                {d.scopes.map((x) => (
                  <CheckRow
                    key={x.id}
                    label={x.name}
                    checked={form.scopes.includes(x.id)}
                    onChange={() => setForm({ ...form, scopes: form.scopes.includes(x.id) ? form.scopes.filter((y) => y !== x.id) : [...form.scopes, x.id] })}
                  />
                ))}
              </Group>
              <Group title="Cameras">
                <CheckRow label="All cameras" checked={form.cameras === null} onChange={() => setForm({ ...form, cameras: form.cameras === null ? [] : null })} />
                {form.cameras !== null &&
                  d.cameras.map((c) => (
                    <CheckRow
                      key={c.id}
                      sub
                      label={c.name}
                      checked={form.cameras!.includes(c.id)}
                      onChange={() => setForm({ ...form, cameras: form.cameras!.includes(c.id) ? form.cameras!.filter((x) => x !== c.id) : [...form.cameras!, c.id] })}
                    />
                  ))}
              </Group>
              <Group title="Works for">
                {[null, ...d.expiryDays].map((n) => (
                  <CheckRow key={String(n)} label={n === null ? "Until revoked" : `${n} days`} checked={form.expiresDays === n} onChange={() => setForm({ ...form, expiresDays: n })} />
                ))}
              </Group>
              <Group>
                <Row
                  label={busy ? "Making the key…" : "Make key"}
                  tone="accent"
                  disabled={busy || !form.name.trim() || form.scopes.length === 0 || (form.cameras !== null && form.cameras.length === 0)}
                  onClick={make}
                />
                <Row label="Cancel" onClick={() => setForm(null)} />
              </Group>
            </>
          )}

          {old.length > 0 && (
            <Group title="Revoked and expired" footer="Listed for 30 days. They no longer work.">
              {old.map((k) => (
                <Row key={k.id} label={k.name} detail={`…${k.hint}`} value={keyState(k) === "revoked" ? "Revoked" : "Expired"} />
              ))}
            </Group>
          )}
        </>
      )}
    </div>
  );
}
