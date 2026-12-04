import { Fragment, useEffect, useRef, useState } from "react";
import { useAuth } from "../auth";
import {
  PRESETS,
  describeStream,
  gb,
  preset,
  addedNotify,
  presetHost,
  presetUrls,
  setup,
  splitLogin,
  streamWarnings,
  type AddedCamera,
  type BaseCamera,
  type BaseEdit,
  type CameraForm,
  type Heard,
  type Label,
  type ProbeResult,
  type RecordMode,
} from "../cameras";
import { BackButton } from "../components/Nav";
import { CheckRow, Group, Row, Switch } from "../components/SettingsUi";
import { Link, goBack, navigate } from "../router";

// Add a camera, or change / remove one added here (admins). Saving writes cameras.json; root applies it on the reference install
// (its apply script; in Docker the app itself) and this page waits for apply-status to reach the saved revision.

const SOUND_NAMES: [Heard, string][] = [["glass_break", "Glass breaking"], ["dog_bark", "Dog barking"]];
const LABEL_NAMES: [Label, string][] = [["person", "People"], ["car", "Cars"], ["dog", "Dogs"], ["cat", "Cats"], ["animal", "Other animals"]];
const RECORD: [RecordMode, string, string][] = [
  ["continuous", "All the time", "Scrub back through everything"],
  ["events", "Only around activity", "Keeps a few seconds either side of what the detector saw"],
  ["off", "Off", "Live view and moments only"],
];
const DAYS = [1, 2, 3, 5, 7, 14, 30];

type Phase = { kind: "edit" } | { kind: "applying"; id: string; stream: string; revision: number; removed?: boolean } | { kind: "done"; id: string; stream: string; removed?: boolean };

export function CameraSetupPage({ id }: { id: string }) {
  const isNew = id === "new";
  const auth = useAuth();
  const me = auth.kind === "in" ? auth.me : null;
  const [prev, setPrev] = useState<AddedCamera | null>(null);
  const [baseCam, setBaseCam] = useState<BaseCamera | null>(null); // a camera from the config file
  const [free, setFree] = useState<number | null>(null);
  const [loaded, setLoaded] = useState(isNew);
  const [name, setName] = useState("");
  const [indoor, setIndoor] = useState(false);
  const [note, setNote] = useState("");
  const [brand, setBrand] = useState("dahua");
  const [host, setHost] = useState("");
  const [main, setMain] = useState("");
  const [sub, setSub] = useState("");
  const [user, setUser] = useState("admin");
  const [password, setPassword] = useState("");
  const [record, setRecord] = useState<RecordMode>("continuous");
  const [days, setDays] = useState(5);
  const [from, setFrom] = useState<"main" | "sub">("main");
  const [detect, setDetect] = useState(true);
  const [labels, setLabels] = useState<Label[]>(["person", "car", "dog", "cat", "animal"]);
  const [describe, setDescribe] = useState(true);
  const [notify, setNotify] = useState<("person" | "car")[]>(["person"]);
  const [deliveries, setDeliveries] = useState(false);
  const [faces, setFaces] = useState(false);
  const [sound, setSound] = useState(false);
  const [sounds, setSounds] = useState<Heard[]>([]); // glass breaking, dog barking: listened for
  const [heardNotify, setHeardNotify] = useState<Heard[]>([]); // ... and pushed
  const [claudeOn, setClaudeOn] = useState<boolean | null>(null);
  const [test, setTest] = useState<{ main: ProbeResult; sub: ProbeResult | null } | null>(null);
  const [testing, setTesting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "edit" });

  useEffect(() => {
    document.title = `${isNew ? "Add a camera" : "Camera"} · Porchlight`;
    fetch("/api/features")
      .then((r) => (r.ok ? r.json() : { claude: false }))
      .then((f: { claude: boolean }) => {
        setClaudeOn(f.claude);
        if (!f.claude && isNew) setDescribe(false);
      }, () => setClaudeOn(false));
    setup.list().then(
      (l) => {
        setFree(l.freeBytes);
        if (isNew) return;
        const a = l.added.find((x) => x.id === id) ?? null;
        setPrev(a);
        setLoaded(true);
        const b = a ? null : (l.base ?? []).find((x) => x.id === id) ?? null;
        setBaseCam(b);
        if (b) {
          const e = b.edit;
          setName(e.name);
          setIndoor(e.indoor);
          setNote(e.note);
          setRecord(e.record.mode);
          setDays(e.record.days);
          setDetect(e.detect.on);
          setLabels(e.detect.labels);
          setDescribe(e.describe);
          setNotify(e.notify.filter((n): n is "person" | "car" => n === "person" || n === "car"));
          setSounds(e.sounds ?? []);
          setHeardNotify(e.notify.filter((n): n is Heard => n === "glass_break" || n === "dog_bark"));
          setDeliveries(e.deliveries);
          setFaces(e.faces);
          setSound(e.sound);
          return;
        }
        if (!a) return;
        setName(a.name);
        setIndoor(a.indoor);
        setNote(a.note);
        const h = presetHost(preset(a.brand), a.main, a.sub);
        setBrand(h ? a.brand : a.brand === "unifi" ? "unifi" : "other");
        setHost(h ?? "");
        setMain(a.main);
        setSub(a.sub ?? "");
        setUser(a.user);
        setRecord(a.record.mode);
        setDays(a.record.days);
        setFrom(a.record.from);
        setDetect(a.detect.on);
        setLabels(a.detect.labels);
        setDescribe(a.describe);
        setNotify(a.notify.filter((n): n is "person" | "car" => n === "person" || n === "car"));
        setSounds(a.sounds ?? []);
        setHeardNotify(a.notify.filter((n): n is Heard => n === "glass_break" || n === "dog_bark"));
        setDeliveries(a.deliveries);
        setFaces(a.faces ?? false);
        setSound(a.sound ?? false);
      },
      (e: Error) => {
        setError(e.message);
        setLoaded(true);
      },
    );
  }, [id, isNew]);

  if (!me?.admin) return null;
  const pushedSounds = heardNotify.filter((h) => sounds.includes(h)); // a sound pushes only while it's listened for

  const p = preset(brand);
  const urls = p.main ? presetUrls(p, host) : main.trim() ? { main: main.trim(), sub: sub.trim() || null } : null;
  const hasSub = !!urls?.sub;
  const probeMain = test?.main.ok ? test.main.video : prev?.probe?.main;
  const probeSub = test?.sub?.ok ? test.sub.video : prev?.probe?.sub;
  const warnings = test?.main.ok ? streamWarnings(test.main.video, test.sub?.ok ? test.sub.video : null) : [];
  const connectionChanged = !baseCam && (!prev || !urls || urls.main !== prev.main || (urls.sub ?? null) !== prev.sub || user !== prev.user || password !== "");

  function pasted(v: string, set: (s: string) => void) {
    const s = splitLogin(v);
    set(s.url);
    if (s.user !== undefined) setUser(s.user);
    if (s.password !== undefined) setPassword(s.password);
    setTest(null);
  }

  async function runTest() {
    if (!urls) return;
    setTesting(true);
    setError(null);
    try {
      setTest(await setup.test({ main: urls.main, sub: urls.sub, user, password }));
    } catch (e) {
      setTest(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setTesting(false);
    }
  }

  function form(): CameraForm {
    const packageCheck = !indoor && describe && claudeOn !== false && deliveries && record !== "off";
    return {
      name: name.trim(),
      indoor,
      note: indoor ? "" : note.trim(),
      brand,
      main: urls!.main,
      sub: urls!.sub,
      user: user.trim(),
      password: isNew ? password : password || null,
      record: { mode: record, days, from: hasSub ? from : "main" },
      detect: { on: detect, labels: detect ? labels : [] },
      describe: !indoor && describe && claudeOn !== false,
      notify: addedNotify(detect, notify, packageCheck, pushedSounds),
      deliveries: packageCheck,
      faces: detect && labels.includes("person") && record !== "off" && faces,
      sound,
      sounds,
      probe: test?.main.ok ? { main: test.main.video, ...(test.sub?.ok ? { sub: test.sub.video } : {}) } : prev?.probe,
    };
  }

  // A config-file camera: the same choices; its streams stay as the file has them. Package alerts follow the package check.
  function baseForm(): BaseEdit {
    const package_ = baseCam!.edit.notify.includes("package") ? (["package"] as const) : [];
    return {
      name: name.trim(),
      indoor,
      note: indoor ? "" : note.trim(),
      record: { mode: record, days },
      detect: { on: detect, labels: detect ? labels : [] },
      // not tied to the key being there now: an unchanged save must leave the file's choice as it is
      describe: !indoor && describe,
      notify: [...(detect ? [...notify, ...package_] : []), ...pushedSounds],
      deliveries: !indoor && describe && deliveries && record !== "off",
      faces: detect && labels.includes("person") && record !== "off" && faces,
      sound,
      sounds,
    };
  }

  async function saveBase() {
    setBusy(true);
    setError(null);
    try {
      const r = await setup.updateBase(baseCam!.id, baseForm());
      setPhase({ kind: "applying", id: baseCam!.id, stream: baseCam!.streams.live, revision: r.revision });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function resetBase() {
    setBusy(true);
    setError(null);
    try {
      const r = await setup.resetBase(baseCam!.id);
      setPhase({ kind: "applying", id: baseCam!.id, stream: baseCam!.streams.live, revision: r.revision });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }

  async function save() {
    if (baseCam) return saveBase();
    setBusy(true);
    setError(null);
    try {
      const r = isNew ? await setup.add(form()) : await setup.update(prev!.id, form());
      setPhase({ kind: "applying", id: r.camera.id, stream: r.camera.streams.main, revision: r.revision });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      const r = await setup.remove(prev!.id);
      setPhase({ kind: "applying", id: prev!.id, stream: prev!.streams.main, revision: r.revision, removed: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }

  const title = isNew ? "Add a camera" : (prev?.name ?? baseCam?.edit.name ?? " ");
  const header = (
    <header className="bar">
      <BackButton label="Back to Settings" onClick={() => goBack("/settings")} />
      <div className="bar-title center">
        <div className="title">{phase.kind === "edit" ? title : name || title}</div>
      </div>
      <span className="icon-button" aria-hidden="true" />
    </header>
  );

  if (phase.kind !== "edit")
    return (
      <div className="page settings-page">
        {header}
        <Applying phase={phase} onDone={setPhase} onBack={() => setPhase({ kind: "edit" })} />
      </div>
    );

  if (!loaded) return <div className="page settings-page">{header}<p className="hint settings-loading">Loading…</p></div>;
  if (!isNew && !prev && !baseCam)
    return (
      <div className="page settings-page">
        {header}
        <p className="settings-banner">This camera isn't one Porchlight knows.</p>
      </div>
    );

  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const canSave = !busy && name.trim().length > 0 && (!!urls || !!baseCam) && (!detect || labels.length > 0) && (detect || record !== "events");

  return (
    <div className="page settings-page">
      {header}
      {error && <p className="settings-banner error" role="alert">{error}</p>}

      <Group title="Camera" footer={indoor ? "Indoor pictures never leave the house: no Claude checks." : "What it sees helps Claude describe what happened."}>
        <label className="row row-field">
          <span className="row-label">Name</span>
          <input value={name} placeholder="Garage" autoFocus={isNew} maxLength={40} onChange={(e) => setName(e.target.value)} />
        </label>
        <Row label="Indoor" control={<Switch label="Indoor" checked={indoor} onChange={(v) => { setIndoor(v); if (v && record === "continuous" && isNew) setRecord("events"); if (!v && record === "events" && isNew) setRecord("continuous"); }} />} />
        {!indoor && (
          <label className="row row-field">
            <span className="row-label">What it sees</span>
            <input value={note} placeholder="the driveway and the street" maxLength={200} onChange={(e) => setNote(e.target.value)} />
          </label>
        )}
      </Group>

      {baseCam ? (
        <Group
          title="Connection"
          footer="Set in the config file. Apple Home, Home Assistant and the wall panels use these streams, so their addresses and logins are changed there."
        >
          <Row label="Live view" value={<span className="mono-detail">{baseCam.streams.live}</span>} />
          {baseCam.streams.record && <Row label="Recording" value={<span className="mono-detail">{baseCam.streams.record}</span>} />}
          {baseCam.streams.detect && <Row label="Detection" value={<span className="mono-detail">{baseCam.streams.detect}</span>} />}
        </Group>
      ) : (
      <Group
        title="Connection"
        footer={
          <>
            {p.hint && <>{p.hint} </>}
            {urls && p.main && <span className="mono-detail">{urls.main}</span>}
            {!isNew && !connectionChanged && " Leave the password empty to keep the saved one."}
          </>
        }
      >
        <label className="row row-tap">
          <span className="row-text">
            <span className="row-label">Brand</span>
          </span>
          <select className="row-select" value={brand} onChange={(e) => { setBrand(e.target.value); setTest(null); }}>
            {PRESETS.map((x) => (
              <option key={x.id} value={x.id}>{x.name}</option>
            ))}
          </select>
        </label>
        {p.main ? (
          <label className="row row-field">
            <span className="row-label">Address</span>
            <input value={host} placeholder="192.0.2.50" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(e) => { setHost(e.target.value.trim()); setTest(null); }} />
          </label>
        ) : (
          <>
            <label className="row row-field">
              <span className="row-label">Main stream</span>
              <input value={main} placeholder="rtsp://192.0.2.50:554/…" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(e) => pasted(e.target.value, setMain)} />
            </label>
            <label className="row row-field">
              <span className="row-label">Sub stream</span>
              <input value={sub} placeholder="optional, smaller" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(e) => pasted(e.target.value, setSub)} />
            </label>
          </>
        )}
        <label className="row row-field">
          <span className="row-label">User name</span>
          <input value={user} autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" onChange={(e) => { setUser(e.target.value); setTest(null); }} />
        </label>
        <label className="row row-field">
          <span className="row-label">Password</span>
          <input type="password" value={password} placeholder={isNew ? "" : "unchanged"} autoComplete="new-password" onChange={(e) => { setPassword(e.target.value); setTest(null); }} />
        </label>
        <Row label={testing ? "Testing…" : "Test connection"} tone="accent" disabled={!urls || testing} onClick={runTest} control={testing ? <span className="spinner small" /> : undefined} />
        {test && (
          <>
            <Row label="Main stream" detail={test.main.ok ? describeStream(test.main.video!) : test.main.error} value={test.main.ok ? "OK" : "Failed"} />
            {test.sub && <Row label="Sub stream" detail={test.sub.ok ? describeStream(test.sub.video!) : test.sub.error} value={test.sub.ok ? "OK" : "Failed"} />}
          </>
        )}
      </Group>
      )}
      {warnings.map((w) => (
        <p key={w} className="settings-banner">{w}</p>
      ))}

      <Group title="Recording" footer={free !== null ? `${gb(free)} free on the recordings disk. Older recordings are deleted after ${days} ${days === 1 ? "day" : "days"}.` : undefined}>
        {RECORD.map(([m, label, detail]) => (
          <CheckRow
            key={m}
            label={label}
            detail={m === "events" && !detect ? "Needs detection (below)" : detail}
            checked={record === m}
            disabled={m === "events" && !detect}
            onChange={() => setRecord(m)}
          />
        ))}
        {record !== "off" && (
          <label className="row row-tap">
            <span className="row-text">
              <span className="row-label">Keep</span>
            </span>
            <select className="row-select" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              {DAYS.map((d) => (
                <option key={d} value={d}>{d} {d === 1 ? "day" : "days"}</option>
              ))}
            </select>
          </label>
        )}
        {record !== "off" && hasSub && (
          <label className="row row-tap">
            <span className="row-text">
              <span className="row-label">Quality</span>
              {(from === "sub" ? probeSub : probeMain) && <span className="row-detail">{describeStream((from === "sub" ? probeSub : probeMain)!)}</span>}
            </span>
            <select className="row-select" value={from} onChange={(e) => setFrom(e.target.value as "main" | "sub")}>
              <option value="main">Full (main stream)</option>
              <option value="sub">Smaller (sub stream)</option>
            </select>
          </label>
        )}
      </Group>

      <Group
        title="Detection"
        footer={
          !detect
            ? "No moments, alerts or search for this camera."
            : baseCam
              ? "Zones are drawn on the camera page. The config file's detection tuning (thresholds, zone rules) is kept."
              : `Runs on the ${hasSub ? "sub" : "main"} stream. Draw zones on the camera page once it's added.`
        }
      >
        <Row label="Look for things" control={<Switch label="Detection" checked={detect} onChange={(v) => { setDetect(v); if (!v && record === "events") setRecord("continuous"); }} />} />
        {detect && LABEL_NAMES.map(([l, label]) => <CheckRow key={l} sub label={label} checked={labels.includes(l)} onChange={() => setLabels(toggle(labels, l))} />)}
      </Group>

      {detect && labels.includes("person") && (
        <Group
          title="Faces"
          footer={
            record === "off"
              ? "Needs recording on: faces come from the full-resolution recording."
              : "Puts names on people you've named in Settings → Faces. Done in the house; faces are never sent anywhere."
          }
        >
          <Row
            label="Recognise faces"
            control={<Switch label="Recognise faces" checked={faces && record !== "off"} disabled={record === "off"} onChange={setFaces} />}
          />
        </Group>
      )}

      <Group
        title="Sound"
        footer="Smoke and CO alarms push everyone who sees this camera, even in quiet hours. Glass breaking is an alert and barking a moment in the list; each pushes only when its phone alert is ticked, then as each person chooses in Settings → Alerts. Listened to in the house; audio is never kept or sent."
      >
        <Row label="Smoke and CO alarms" control={<Switch label="Listen for smoke and CO alarms" checked={sound} onChange={setSound} />} />
        {SOUND_NAMES.map(([h, label]) => (
          <Fragment key={h}>
            <Row label={label} control={<Switch label={`Listen for ${label.toLowerCase()}`} checked={sounds.includes(h)} onChange={() => setSounds(toggle(sounds, h))} />} />
            {sounds.includes(h) && (
              <CheckRow sub label={`Phone alert for ${label.toLowerCase()}`} checked={heardNotify.includes(h)} onChange={() => setHeardNotify(toggle(heardNotify, h))} />
            )}
          </Fragment>
        ))}
      </Group>

      {detect && (
        <Group
          title="Phone alerts"
          footer={
            !indoor && describe && claudeOn
              ? "Claude checks each one first, so false alarms stay quiet. Each person chooses when they're told, in Settings → Alerts."
              : "Straight from the detector on this machine. Each person chooses when they're told, in Settings → Alerts."
          }
        >
          <CheckRow label="People" checked={notify.includes("person")} onChange={() => setNotify(toggle(notify, "person"))} />
          <CheckRow label="Cars" checked={notify.includes("car")} onChange={() => setNotify(toggle(notify, "car"))} />
        </Group>
      )}

      {!indoor && detect && (
        <Group
          title="Claude"
          footer={
            claudeOn === false
              ? "Needs your own Anthropic API key: an admin adds it in Settings → This install. Detection, recording, alerts and search by appearance all work without it."
              : describe
                ? "A still of each alert goes to Claude, which hushes false alarms and says what happened."
                : "Off: alerts come straight from the detector."
          }
        >
          <Row
            label="Check alerts with Claude"
            control={<Switch label="Check alerts with Claude" checked={describe && claudeOn !== false} disabled={claudeOn === false} onChange={setDescribe} />}
          />
          {describe && claudeOn !== false && (
            <>
              <CheckRow
                sub
                label="Package check"
                detail={record === "off" ? "Needs recording on" : "Before and after pictures of each visit: was a package left or picked up?"}
                checked={deliveries && record !== "off"}
                disabled={record === "off"}
                onChange={() => setDeliveries(!deliveries)}
              />
            </>
          )}
        </Group>
      )}

      <div className="settings-actions">
        <button type="button" className="primary-button settings-primary" disabled={!canSave} onClick={save}>
          {busy ? "Saving…" : isNew ? "Add camera" : "Save changes"}
        </button>
        <p className="group-footer">
          {baseCam
            ? "Saving restarts only what the change touches (this camera's recorder, the detector, the app); live view keeps going."
            : <>
                {!test?.main.ok && connectionChanged && "Test the connection first if you can. "}
                Saving restarts the stream core (go2rtc) when the connection changes: every camera blinks for about 10 seconds.
              </>}
        </p>
      </div>

      {baseCam?.edited && (
        <Group footer={confirm ? "Everything on this page goes back to what the config file says." : "Changed here. The config file's own settings are kept underneath."}>
          {confirm ? (
            <Row label="Go back to the config file's settings" tone="danger" disabled={busy} onClick={resetBase} />
          ) : (
            <Row label="Undo changes made here" tone="danger" onClick={() => setConfirm(true)} />
          )}
        </Group>
      )}

      {!isNew && prev && (
        <Group footer={confirm ? `Recording stops now; what's recorded is deleted after 5 days.` : undefined}>
          {confirm ? (
            <Row label={`Remove ${prev.name} for good`} tone="danger" disabled={busy} onClick={remove} />
          ) : (
            <Row label={`Remove ${prev.name}`} tone="danger" onClick={() => setConfirm(true)} />
          )}
        </Group>
      )}
    </div>
  );
}

/** Waits for root to apply the save (apply-status.json), then shows a picture from the new camera. */
function Applying({ phase, onDone, onBack }: { phase: Exclude<Phase, { kind: "edit" }>; onDone: (p: Phase) => void; onBack: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  const [frame, setFrame] = useState(0);
  const [picture, setPicture] = useState<"loading" | "ok" | "none">("loading");
  const started = useRef(Date.now());

  useEffect(() => {
    if (phase.kind !== "applying") return;
    let stop = false;
    const tick = async () => {
      if (stop) return;
      try {
        const l = await setup.list(); // fails for a few seconds while the app restarts: keep trying
        const s = l.status;
        if (s && s.revision >= phase.revision) {
          if (s.ok) return onDone({ kind: "done", id: phase.id, stream: phase.stream, removed: phase.removed });
          return setError(s.error ?? "Porchlight couldn't apply the change");
        }
      } catch {
        /* app restarting */
      }
      if (Date.now() - started.current > 20_000) setSlow(true);
      if (Date.now() - started.current > 180_000) return setError("Nothing happened after 3 minutes. Check the app's log (docker compose logs app; on a systemd install, journalctl -u porchlight-apply).");
      setTimeout(tick, 1500);
    };
    tick();
    return () => {
      stop = true;
    };
  }, [phase, onDone]);

  // go2rtc may need a few seconds to reach the camera after its restart.
  useEffect(() => {
    if (phase.kind !== "done" || phase.removed || picture === "ok" || frame > 8) {
      if (frame > 8 && picture !== "ok") setPicture("none");
      return;
    }
    const t = setTimeout(() => setFrame((f) => f + 1), 2500);
    return () => clearTimeout(t);
  }, [phase, frame, picture]);

  if (error)
    return (
      <>
        <p className="settings-banner error" role="alert">{error}</p>
        <div className="settings-actions">
          <button type="button" className="primary-button settings-primary" onClick={onBack}>Back to the settings</button>
        </div>
      </>
    );

  if (phase.kind === "applying")
    return (
      <Group title={phase.removed ? "Removing" : "Setting up"} footer={slow ? "Still working: restarting the detector can take half a minute." : "Restarting what changed on Porchlight…"}>
        <Row label={phase.removed ? "Stopping the camera" : "Connecting the camera"} control={<span className="spinner small" />} />
      </Group>
    );

  if (phase.removed)
    return (
      <Group footer="Its recordings are deleted after 5 days.">
        <Row label="Camera removed" />
        <Row label="Back to Settings" tone="accent" onClick={() => navigate("/settings", { replace: true })} />
      </Group>
    );

  return (
    <>
      <div className="setup-frame">
        {picture === "none" ? (
          <p className="hint">No picture yet. If it stays blank, check the address and password (Edit below).</p>
        ) : (
          <img
            key={frame}
            src={`/go2rtc/api/frame.jpeg?src=${encodeURIComponent(phase.stream)}&n=${frame}`}
            alt=""
            onLoad={() => setPicture("ok")}
            onError={() => setPicture((p) => (p === "ok" ? p : "loading"))}
            style={picture === "ok" ? undefined : { visibility: "hidden" }}
          />
        )}
        {picture === "loading" && <span className="spinner" />}
      </div>
      <Group footer={picture === "ok" ? "Connected. Draw zones so alerts only count where they matter." : undefined}>
        <Row label="Open the camera" tone="accent" href={`/camera/${encodeURIComponent(phase.id)}`} />
        <Row label="Draw zones" href={`/camera/${encodeURIComponent(phase.id)}/zones`} />
        <Row label="Edit settings" onClick={() => { onBack(); navigate(`/settings/cameras/${encodeURIComponent(phase.id)}`, { replace: true }); }} />
      </Group>
      <p className="hint settings-loading">
        <Link href="/settings">Back to Settings</Link>
      </p>
    </>
  );
}
