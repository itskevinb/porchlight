import { useEffect, useState } from "react";
import { BackButton } from "../components/Nav";
import { Group, Row } from "../components/SettingsUi";
import { duration } from "../format";
import { presenceLink, presenceUnlink, pushStatus, type PushStatus } from "../push";
import { goBack } from "../router";

// Location setup: a private link per person; the phone's own automation calls <link>/home and <link>/away when it
// arrives or leaves (iPhone Shortcuts, Android MacroDroid). Porchlight only ever learns "home" or "away".

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const android = /Android/.test(navigator.userAgent);

export function LocationPage() {
  const [st, setSt] = useState<PushStatus | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [os, setOs] = useState<"iphone" | "android">(android ? "android" : "iphone");

  const refresh = () => pushStatus().then(setSt, (e: Error) => setError(e.message));
  useEffect(() => {
    document.title = "Location · Porchlight";
    refresh();
  }, []);

  async function run(fn: () => Promise<unknown>) {
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const home = link && `${link}/home`;
  const away = link && `${link}/away`;
  const p = st?.presence;

  async function copyIt(what: string, text: string) {
    setCopied((await copy(text)) ? what : null);
  }

  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Settings" onClick={() => goBack("/settings")} />
        <div className="bar-title center">
          <div className="title">Location</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>

      {error && <p className="settings-banner error" role="alert">{error}</p>}

      <Group footer="Your phone works out when you arrive or leave home and tells Porchlight. Porchlight never sees where you are, only home or away.">
        <Row
          label="Right now"
          value={!p ? "…" : !p.state || !p.at ? (p.linked ? "Waiting for your phone" : "Not set up") : `${p.state === "home" ? "Home" : "Away"} · ${duration(Date.now() / 1000 - p.at)} ago${p.source === "app" ? " · from the app" : p.linked ? " · from your link" : ""}`}
        />
      </Group>

      {!link && (
        <Group footer={p?.linked ? "Making a new link stops the old one: update your phone's automations with the new addresses." : undefined}>
          <Row label={p?.linked ? "Make a new link" : "Create my link"} tone="accent" onClick={() => run(async () => setLink((await presenceLink()).link))} />
        </Group>
      )}

      {link && (
        <>
          <Group title="Your addresses" footer="Keep these private: anyone with them can mark you home or away.">
            <Row label="Home" detail={<code className="mono-break">{home}</code>} control={<button type="button" className="row-action" onClick={() => copyIt("home", home!)}>{copied === "home" ? "Copied" : "Copy"}</button>} />
            <Row label="Away" detail={<code className="mono-break">{away}</code>} control={<button type="button" className="row-action" onClick={() => copyIt("away", away!)}>{copied === "away" ? "Copied" : "Copy"}</button>} />
            {/* same site as this page (the link's host may differ on the LAN address) */}
            <Row label="Try “I'm home”" tone="accent" onClick={() =>
                run(async () => {
                  const r = await fetch(new URL(home!).pathname, { method: "POST" });
                  if (!r.ok) throw new Error(`That link didn't work: Porchlight answered ${r.status}`);
                })
              }
            />
          </Group>

          <div className="segmented" role="tablist">
            <button type="button" role="tab" aria-selected={os === "iphone"} onClick={() => setOs("iphone")}>
              iPhone
            </button>
            <button type="button" role="tab" aria-selected={os === "android"} onClick={() => setOs("android")}>
              Android
            </button>
          </div>

          {os === "iphone" ? (
            <Group title="On iPhone (Shortcuts app)">
              <ol className="steps">
                <li>Open <b>Shortcuts</b>, tap <b>Automation</b>, then <b>+</b> (New Automation).</li>
                <li>Pick <b>Arrive</b>, choose your home as the location, and pick <b>Run Immediately</b>. Tap Next.</li>
                <li>Pick <b>New Blank Automation</b>, add the action <b>Get Contents of URL</b>, and paste the <b>Home</b> address.</li>
                <li>Expand the action and set <b>Method</b> to <b>POST</b>. Tap Done.</li>
                <li>Make a second automation the same way with <b>Leave</b> and the <b>Away</b> address.</li>
              </ol>
            </Group>
          ) : (
            <Group title="On Android (MacroDroid, free on Google Play)">
              <ol className="steps">
                <li>In <b>MacroDroid</b>, add a macro. Trigger: <b>Location → Geofence</b>, <b>Enter area</b>, and draw an area around home.</li>
                <li>Action: <b>Connectivity → HTTP Request</b>, method <b>POST</b>, URL = the <b>Home</b> address. Save.</li>
                <li>Add a second macro with <b>Exit area</b> and the <b>Away</b> address.</li>
                <li>Let MacroDroid use location all the time and run in the background, or Android may pause it.</li>
              </ol>
            </Group>
          )}
        </>
      )}

      {p?.linked && (
        <Group>
          {confirm ? (
            <Row label="Turn off location for good" tone="danger" onClick={() => run(async () => {
              await presenceUnlink();
              setLink(null);
              setConfirm(false);
            })} />
          ) : (
            <Row label="Turn off location" tone="danger" onClick={() => setConfirm(true)} />
          )}
        </Group>
      )}
    </div>
  );
}
