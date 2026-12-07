import { Fragment, useEffect, useState } from "react";
import { aim, familiar, homekit, ignoreSuggestions, recap, useCameras, useData, watches, type RecapSettings, type Watch } from "../api";
import { useSharesOn } from "../shares";
import { useIntegrationsOn } from "../apikeys";
import { AIM_LABEL } from "./Aim";
import { addPasskey, loadMe, passkeysPossible, people, publicHost, removePasskey, sessions, setClock, signOut, useAuth, type Person, type SignedIn } from "../auth";
import { BackButton } from "../components/Nav";
import { CheckRow, Group, Row, Switch, initial } from "../components/SettingsUi";
import { SourceNotice } from "../components/SourceNotice";
import { countOf, duration, lastUsed } from "../format";
import { disablePush, enablePush, pushBlocker, pushStatus, removeOtherPushDevices, removePushDevice, setOnlyUnusual, setRules, testPush, unusualPrefs, type Mode, type PushStatus, type Rules, type UnusualPrefs } from "../push";
import { goBack } from "../router";
import { useAction } from "../useAction";
import { setup, type SetupList } from "../cameras";
import { SNAPSHOT_EVERY, setTilePrefs, useTilePrefs } from "../tiles";
import { inHouse } from "../zone";

// Settings: grouped like iOS Settings. Notifications and what alerts you, your passkeys, people (admins), sign-out.
// A person's own page (Person.tsx) holds their cameras, admin, reset and removal.

export const when = (t: number) => new Date(t * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric", ...inHouse() });

export function camerasLabel(ids: string[] | null, cameras: { id: string; name: string }[]): string {
  if (ids === null) return "All cameras";
  const names = cameras.filter((c) => ids.includes(c.id)).map((c) => c.name);
  return names.length === 0 ? "No cameras" : names.length <= 2 ? names.join(", ") : `${names.length} cameras`;
}

export function SettingsPage() {
  const auth = useAuth();
  const me = auth.kind === "in" ? auth.me : null;
  const cameras = useCameras();
  const [push, setPush] = useState<PushStatus | null>(null);
  const [unusual, setUnusual] = useState<UnusualPrefs | null>(null);
  const [mine, setMine] = useState<{ watches: Watch[]; max: number } | null>(null);
  const [recapOn, setRecapOn] = useState<RecapSettings | null>(null);
  const aimList = useData(me?.admin ? "aim" : null, () => aim.list(), 60_000).data;
  const ignoreList = useData(me?.admin ? "ignoreSuggestions" : null, () => ignoreSuggestions.list(), 60_000).data;
  const homeList = useData(me?.admin ? "homekit" : null, () => homekit.list(), 60_000).data;
  const sharesOn = useSharesOn();
  const integrationsOn = useIntegrationsOn();
  const fam = useData(me ? "familiar" : null, familiar.get); // absent (404) when no camera recognises faces
  const [list, setList] = useState<Person[] | null>(null);
  const [signedIn, setSignedIn] = useState<SignedIn[] | null>(null);
  const [cams, setCams] = useState<SetupList | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run: act } = useAction({ quietCancel: true });
  const blocker = pushBlocker();
  const tiles = useTilePrefs();

  useEffect(() => {
    document.title = "Settings · Porchlight";
    pushStatus().then(setPush, () => setPush(null));
    unusualPrefs().then(setUnusual); // null when the install has "unusual for this time" off
    sessions.list().then(setSignedIn, () => setSignedIn(null));
    watches.list().then(setMine, () => setMine(null)); // absent when the install has no visual search or no push
    recap.settings().then(setRecapOn, () => setRecapOn(null));
  }, []);
  useEffect(() => {
    if (me?.admin) people.list().then(setList, () => setList(null));
    if (me?.admin) setup.list().then(setCams, () => setCams(null));
  }, [me?.admin]);

  function run(fn: () => Promise<unknown>, after?: () => Promise<unknown>) {
    setNote(null);
    return act(async () => {
      await fn();
      await after?.();
    }).finally(() => setConfirm(null));
  }
  // shown at once; a failed save puts back what the server has
  const saveRecap = (patch: Partial<RecapSettings>) => {
    setRecapOn((s) => s && { ...s, ...patch });
    run(() => recap.set(patch).then(setRecapOn, async (e) => {
      await recap.settings().then(setRecapOn).catch(() => {});
      throw e;
    }));
  };
  const refreshPush = () => pushStatus().then(setPush);
  const refreshSessions = () => Promise.all([sessions.list().then(setSignedIn), loadMe()]); // loadMe: the device count below
  const otherPush = push?.devices.filter((d) => !d.here) ?? [];
  const others = signedIn?.filter((x) => !x.here) ?? [];

  if (!me) return null;
  // this page's origin in auth.origins (the browser's view), or the server says so: a proxy can't hide them (PR 71 review)
  const passkeysHere = passkeysPossible(me.passkeysHere);

  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back" onClick={() => goBack("/")} />
        <div className="bar-title center">
          <div className="title">Settings</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>

      <div className="profile">
        {initial(me.display)}
        <div>
          <div className="profile-name">{me.display}</div>
          <div className="row-detail">
            {me.name}
            {me.admin ? " · Admin" : ""}
          </div>
        </div>
      </div>

      {error && <p className="settings-banner error" role="alert">{error}</p>}
      {note && <p className="settings-banner">{note}</p>}

      <Group
        title="Notifications"
        footer={
          blocker ??
          (otherPush.length > 0
            ? "Tap a device to stop its alerts. It can turn them back on from its own Settings."
            : "Alerts are moments Claude checked as real: people, cars, deliveries.")
        }
      >
        <Row
          label="This device"
          control={
            <Switch
              label="Notifications on this device"
              checked={!!push?.here}
              disabled={busy || !!blocker || !push}
              onChange={(on) => run(on ? enablePush : disablePush, refreshPush)}
            />
          }
        />
        {otherPush.map((d) =>
          confirm === `push:${d.id}` ? (
            <Row
              key={d.id}
              label={`Stop alerts to this ${d.device}`}
              detail="Tap again to confirm"
              tone="danger"
              disabled={busy}
              onClick={() => run(() => removePushDevice(d.id), refreshPush)}
            />
          ) : (
            <Row key={d.id} label={d.device} detail={`Added ${when(d.created)}`} value="Remove" onClick={() => setConfirm(`push:${d.id}`)} />
          ),
        )}
        {otherPush.length > 1 &&
          (confirm === "push:others" ? (
            <Row
              label={`Stop alerts to ${otherPush.length} other devices`}
              detail="Tap again to confirm"
              tone="danger"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const n = await removeOtherPushDevices();
                  setNote(`Alerts stopped on ${n} ${n === 1 ? "device" : "devices"}.`);
                }, refreshPush)
              }
            />
          ) : (
            <Row label="Turn off on all other devices" tone="danger" onClick={() => setConfirm("push:others")} />
          ))}
        {push && push.devices.length > 0 && (
          <Row
            label="Send a test"
            tone="accent"
            disabled={busy}
            onClick={() =>
              run(async () => {
                const r = await testPush();
                setNote(`Test sent to ${r.sent} of ${r.devices} ${r.devices === 1 ? "device" : "devices"}.`);
              })
            }
          />
        )}
      </Group>

      {push && cameras.length > 0 && (
        <AlertRules
          push={push}
          cameras={cameras}
          unusual={unusual}
          onOnlyUnusual={(camera, only) => {
            setUnusual(unusual && { ...unusual, only: only ? [...unusual.only, camera] : unusual.only.filter((c) => c !== camera) });
            run(() => setOnlyUnusual(camera, only).then((r) => setUnusual((u) => u && { ...u, only: r.only }), async (e) => {
              await unusualPrefs().then(setUnusual);
              throw e;
            }));
          }}
          onChange={(patch) => {
            setPush({ ...push, rules: { ...push.rules, ...patch, cameras: { ...push.rules.cameras, ...patch.cameras } } });
            // shown at once; a failed save puts back what the server has (it kept showing the wrong rule, WEB-15)
            run(() => setRules(patch).catch(async (e) => {
              await refreshPush().catch(() => {});
              throw e;
            }));
          }}
        />
      )}

      {push && fam.data && (
        <Group
          title="Family"
          footer={
            fam.data.family.length
              ? "Only when every person seen is recognised as family, with a clear match. Faces are usually named a minute after a visit, so most alerts still come. Never for smoke or CO alarms."
              : "No one is marked as family yet: an admin marks them in Settings → Faces."
          }
        >
          <Row
            label="Don't alert me when only family is seen"
            control={
              <Switch
                label="Don't alert me when only family is seen"
                checked={fam.data.skip}
                disabled={busy}
                onChange={(skip) => {
                  fam.setData({ ...fam.data!, skip });
                  run(() => familiar.setSkip(skip).catch(async (e) => {
                    await fam.reload().catch(() => {});
                    throw e;
                  }));
                }}
              />
            }
          />
        </Group>
      )}

      {push && mine && (
        <Group
          title="Alerts in your words"
          footer={mine.watches.length ? "Matched by how things look, inside the house. Claude double-checks on outdoor cameras." : 'Get told about something specific, like "a person carrying a box" or "the white pickup".'}
        >
          {mine.watches.map((w) => (
            <Row
              key={w.id}
              label={w.text}
              detail={`${camerasLabel(w.cameras.length ? w.cameras : null, cameras)} · ${LEVEL_LABEL[w.level]}${w.when === "always" ? "" : w.when === "away" ? " · when I'm away" : " · when nobody's home"}`}
              value={w.on ? undefined : "Off"}
              href={`/settings/alerts/${encodeURIComponent(w.id)}`}
            />
          ))}
          {mine.watches.length < mine.max && <Row label="Add an alert" tone="accent" href="/settings/alerts/new" />}
        </Group>
      )}

      <Group
        title="Daily recap"
        footer={recapOn?.on ? `Each evening at ${recapOn.at}, house time: who came by, deliveries, anything unusual.` : "One push each evening with the day in a line, opening the day's timeline."}
      >
        <Row label="Today's recap" href="/recap" />
        {push && recapOn && (
          <Row label="Evening push" control={<Switch label="Evening push" checked={recapOn.on} onChange={(on) => saveRecap({ on })} />} />
        )}
        {push && recapOn?.on && (
          <label className="row row-field">
            <span className="row-label">At</span>
            <input type="time" value={recapOn.at} onChange={(e) => e.target.value && saveRecap({ at: e.target.value })} />
          </label>
        )}
      </Group>

      <Group
        title="Now page"
        footer="Camera tiles on this device. Snapshots use far less data. iPhone can't tell Wi-Fi from cellular, so Auto there means live at home, snapshots anywhere else."
      >
        <CheckRow label="Auto" detail="Live on Wi-Fi at home, snapshots on cellular" checked={tiles.mode === "auto"} onChange={() => setTilePrefs({ mode: "auto" })} />
        <CheckRow label="Live video" detail="Always" checked={tiles.mode === "live"} onChange={() => setTilePrefs({ mode: "live" })} />
        <CheckRow label="Snapshots" detail="Always" checked={tiles.mode === "snapshots"} onChange={() => setTilePrefs({ mode: "snapshots" })} />
        {tiles.mode !== "live" &&
          SNAPSHOT_EVERY.map((s) => (
            <CheckRow key={s} sub label={`Every ${s} seconds`} checked={tiles.every === s} onChange={() => setTilePrefs({ every: s })} />
          ))}
      </Group>

      <Group title="Clock" footer="On every device you sign in on, and in Ask's answers.">
        <CheckRow label="24-hour" detail="14:30" checked={me.clock !== "12"} disabled={busy} onChange={() => me.clock === "12" && run(() => setClock("24"))} />
        <CheckRow label="12-hour" detail="2:30 PM" checked={me.clock === "12"} disabled={busy} onChange={() => me.clock !== "12" && run(() => setClock("12"))} />
      </Group>

      <Group title="Passkeys" footer={passkeysHere ? "Sign in with Face ID or your fingerprint instead of a password." : `Passkeys can be added on ${publicHost() ?? "Porchlight's HTTPS address"}.`}>
        {me.passkeys.map((k) => (
          <Row
            key={k.id}
            label={k.name}
            detail={`Added ${when(k.created)}`}
            control={
              confirm === k.id ? (
                <button type="button" className="row-action danger" onClick={() => run(() => removePasskey(k.id))} disabled={busy}>
                  Confirm
                </button>
              ) : (
                <button type="button" className="row-action" onClick={() => setConfirm(k.id)}>
                  Remove
                </button>
              )
            }
          />
        ))}
        {passkeysHere && <Row label="Add a passkey" tone="accent" disabled={busy} onClick={() => run(addPasskey)} />}
        {!passkeysHere && me.passkeys.length === 0 && <Row label="No passkeys yet" />}
      </Group>

      {me.admin && (
        <Group title="This install">
          <Row label="Time zone, storage and Claude" href="/settings/install" />
          <Row label="Audit log" detail="Who signed in, watched or changed things" href="/settings/audit" />
          <Row label="Off-site copies" href="/settings/offsite" />
          {integrationsOn && <Row label="API and Home Assistant" detail="API keys, and what Home Assistant sees" href="/settings/api" />}
        </Group>
      )}

      {me.admin && sharesOn && (
        <Group footer="Links to a moment's clip or snapshot that open without an account until they expire.">
          <Row label="Shared links" href="/settings/shares" />
        </Group>
      )}

      {me.admin && ignoreList && ignoreList.length > 0 && (
        <Group title="Ignore suggestions" footer="When Claude keeps saying the same spot isn't real (a decoration, a shadow), Porchlight suggests an ignore area there. Nothing changes until you add it.">
          {ignoreList.slice(0, 8).map((x) => (
            <Row
              key={x.id}
              label={x.cameraName}
              detail={`${x.count} false ${countOf(x.label, x.count)} in one spot`}
              value={x.status === "pending" ? <span className="accent">Waiting for you</span> : x.status === "added" ? "Added" : "Left alone"}
              href={`/settings/ignore/${encodeURIComponent(x.id)}`}
            />
          ))}
        </Group>
      )}

      <Group>
        <Row label="Camera health" detail="Offline, covered, moved or blurry cameras" href="/settings/health" />
      </Group>

      {me.admin && aimList && aimList.length > 0 && (
        <Group title="Camera aim" footer="Checked every 5 minutes: is each camera still pointing where its zones were drawn?">
          {aimList.map((a) => (
            <Row key={a.id} label={a.name} detail={a.status === "moved" ? a.describe : undefined} value={<span className={a.status === "moved" || a.status === "covered" || a.status === "lost" ? "danger" : undefined}>{AIM_LABEL[a.status]}</span>} href={`/settings/aim/${encodeURIComponent(a.id)}`} />
          ))}
        </Group>
      )}

      {me.admin && homeList && homeList.length > 0 && (
        <Group title="Apple Home" footer="Cameras shared with the Home app on iPhone, iPad and Apple TV (live view and snapshots).">
          {homeList.map((h) => (
            <Row key={h.id} label={h.camera?.name ?? h.name} detail={h.name} value={h.paired ? "Added" : <span className="accent">Ready to add</span>} href={`/settings/homekit/${encodeURIComponent(h.id)}`} />
          ))}
        </Group>
      )}

      {me.admin && cameras.some((c) => c.faces) && (
        <Group title="Faces" footer="Recognised in the house, never sent anywhere.">
          <Row label="People and faces to name" href="/settings/faces" />
        </Group>
      )}

      {me.admin && cams && (
        <Group
          title="Cameras"
          footer={
            cams.status && !cams.status.ok && cams.status.revision >= cams.revision
              ? `The last change didn't apply: ${cams.status.error ?? "unknown error"}`
              : "Tap a camera to change it. Cameras from the config file keep their stream addresses there; the ones added here can also be removed."
          }
        >
          {cams.cameras.map((c) => (
            <Row
              key={c.id}
              label={c.name}
              detail={[c.indoor ? "Indoor" : "Outdoor", c.added ? "Added here" : c.edited ? "Config file, changed here" : "Config file"].join(" · ")}
              href={`/settings/cameras/${encodeURIComponent(c.id)}`}
            />
          ))}
          {cams.added
            .filter((a) => !cams.cameras.some((c) => c.id === a.id))
            .map((a) => (
              <Row key={a.id} label={a.name} detail="Being set up" href={`/settings/cameras/${encodeURIComponent(a.id)}`} />
            ))}
          <Row label="Add a camera" tone="accent" href="/settings/cameras/new" />
        </Group>
      )}

      {me.admin && (
        <Group title="People">
          {(list ?? []).map((p) => (
            <Row
              key={p.id}
              leading={initial(p.display)}
              label={p.id === me.id ? `${p.display} (you)` : p.display}
              detail={[p.admin ? "Admin" : camerasLabel(p.cameras, cameras), !p.ready && "Not set up yet"].filter(Boolean).join(" · ")}
              href={`/settings/people/${encodeURIComponent(p.id)}`}
            />
          ))}
          <Row label="Add a person" tone="accent" href="/settings/people/new" />
        </Group>
      )}

      {signedIn && (
        <Group
          title="Signed in"
          footer={others.length > 0 ? "Signing a device out doesn't stop its alerts: remove it under Notifications too." : "Only this device."}
        >
          {signedIn.map((x) =>
            x.here ? (
              <Row key={x.id} label={x.device} detail="This device" />
            ) : confirm === `session:${x.id}` ? (
              <Row
                key={x.id}
                label={`Sign out this ${x.device}`}
                detail="Tap again to confirm"
                tone="danger"
                disabled={busy}
                onClick={() => run(() => sessions.end(x.id), refreshSessions)}
              />
            ) : (
              <Row
                key={x.id}
                label={x.device}
                detail={`Last used ${lastUsed(x.lastSeen)} · since ${when(x.created)}`}
                value="Sign out"
                onClick={() => setConfirm(`session:${x.id}`)}
              />
            ),
          )}
          {others.length > 1 &&
            (confirm === "session:others" ? (
              <Row
                label={`Sign out ${others.length} other devices`}
                detail="Tap again to confirm"
                tone="danger"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    const { ended } = await sessions.endOthers();
                    setNote(`Signed out ${ended} other ${ended === 1 ? "device" : "devices"}.`);
                  }, refreshSessions)
                }
              />
            ) : (
              <Row label="Sign out all other devices" tone="danger" onClick={() => setConfirm("session:others")} />
            ))}
        </Group>
      )}

      <Group footer={`Signed in on ${me.devices} ${me.devices === 1 ? "device" : "devices"}.`}>
        <Row label="Sign out" disabled={busy} onClick={() => run(() => signOut(false))} />
        {confirm === "everywhere" ? (
          <Row label={`Sign out all ${me.devices} devices`} tone="danger" disabled={busy} onClick={() => run(() => signOut(true))} />
        ) : (
          <Row label="Sign out everywhere" tone="danger" onClick={() => setConfirm("everywhere")} />
        )}
      </Group>
      <SourceNotice />
    </div>
  );
}

const LEVEL_LABEL: Record<Watch["level"], string> = { strict: "Strict", normal: "Normal", loose: "Loose" };
const MODE_LABEL: Record<Mode, string> = { always: "Always", away: "When I'm away", nobody: "When nobody's home", off: "Off" };

function presenceLine(p: PushStatus["presence"]): string {
  if (!p.linked) return "Not set up";
  if (!p.state || !p.at) return "Waiting for your phone";
  return `${p.state === "home" ? "Home" : "Away"} · ${duration(Date.now() / 1000 - p.at)} ago`;
}

/** Per camera: when to tell me. Quiet hours. Where my phone says I am. */
function AlertRules({
  push,
  cameras,
  onChange,
  unusual,
  onOnlyUnusual,
}: {
  push: PushStatus;
  cameras: { id: string; name: string }[];
  onChange: (patch: Partial<Rules>) => void;
  unusual: UnusualPrefs | null;
  onOnlyUnusual: (camera: string, only: boolean) => void;
}) {
  const r = push.rules;
  const usesPresence = cameras.some((c) => r.cameras[c.id] === "away" || r.cameras[c.id] === "nobody");
  return (
    <>
      <Group
        title="Alerts"
        footer={
          usesPresence && !push.presence.linked
            ? "\"When I'm away\" needs your location: set it up below. Until then you're treated as away."
            : unusual?.only.some((c) => (r.cameras[c] ?? "off") !== "off")
              ? "Only moments Claude checked as real. \"Only when unusual\": just the ones rare for that camera at that time of day, like a person in the yard at 3 AM. Smoke and CO alarms always come through."
              : "Only moments Claude checked as real: people, cars, deliveries."
        }
      >
        {cameras.map((c) => (
          <Fragment key={c.id}>
            <label className="row row-tap">
              <span className="row-text">
                <span className="row-label">{c.name}</span>
              </span>
              <select
                className="row-select"
                value={r.cameras[c.id] ?? "off"}
                onChange={(e) => onChange({ cameras: { [c.id]: e.target.value as Mode } })}
              >
                {(Object.keys(MODE_LABEL) as Mode[]).map((m) => (
                  <option key={m} value={m}>
                    {MODE_LABEL[m]}
                  </option>
                ))}
              </select>
            </label>
            {unusual?.cameras.includes(c.id) && (r.cameras[c.id] ?? "off") !== "off" && (
              <div className="row row-sub">
                <span className="row-text">
                  <span className="row-label">Only when unusual</span>
                </span>
                <Switch label={`${c.name}: only when unusual`} checked={unusual.only.includes(c.id)} onChange={(on) => onOnlyUnusual(c.id, on)} />
              </div>
            )}
          </Fragment>
        ))}
      </Group>

      <Group title="Quiet hours" footer={r.quiet.on ? "No alerts in this window, whatever the camera says." : undefined}>
        <Row label="Quiet hours" control={<Switch label="Quiet hours" checked={r.quiet.on} onChange={(on) => onChange({ quiet: { ...r.quiet, on } })} />} />
        {r.quiet.on && (
          <>
            <label className="row row-field">
              <span className="row-label">From</span>
              <input type="time" value={r.quiet.from} onChange={(e) => e.target.value && onChange({ quiet: { ...r.quiet, from: e.target.value } })} />
            </label>
            <label className="row row-field">
              <span className="row-label">To</span>
              <input type="time" value={r.quiet.to} onChange={(e) => e.target.value && onChange({ quiet: { ...r.quiet, to: e.target.value } })} />
            </label>
          </>
        )}
      </Group>

      <Group
        title="Location"
        footer={
          push.othersReporting > 0
            ? `${push.othersHome} of ${push.othersReporting} other ${push.othersReporting === 1 ? "person" : "people"} with location home.`
            : "Your phone tells Porchlight when you arrive or leave home. Only home or away is sent, never where you are."
        }
      >
        <Row label="You" value={presenceLine(push.presence)} />
        <Row label={push.presence.linked ? "Location setup" : "Set up location"} tone={push.presence.linked ? undefined : "accent"} href="/settings/location" />
      </Group>
    </>
  );
}
