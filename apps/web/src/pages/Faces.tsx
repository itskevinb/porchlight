import { useEffect, useState } from "react";
import { faces as facesApi, familiar, useData, type FacePerson, type FaceVisit } from "../api";
import { useAuth } from "../auth";
import { BackButton } from "../components/Nav";
import { FaceSheet } from "../components/FaceSheet";
import { Group, Row, Switch } from "../components/SettingsUi";
import { clock, dayLabel } from "../format";
import { goBack, Link, navigate } from "../router";
import { useAction } from "../useAction";

// Settings → Faces (admins): the people Porchlight knows, and recent visits whose faces nobody is matched to yet.
// Everything here stays in the house: faces are found and compared on the server, never sent anywhere.

export function FacesPage() {
  const auth = useAuth();
  const admin = auth.kind === "in" && auth.me.admin;
  const people = useData(admin ? "faces:people" : null, facesApi.people);
  const visits = useData(admin ? "faces:unnamed" : null, () => facesApi.unnamed(7), 30_000);
  const [naming, setNaming] = useState<FaceVisit | null>(null);

  useEffect(() => {
    document.title = "Faces · Porchlight";
  }, []);

  const reload = () => {
    setNaming(null);
    people.reload();
    visits.reload();
  };
  const known = (people.data ?? []).filter((p) => !p.ignore);
  const ignored = (people.data ?? []).find((p) => p.ignore);
  const error = people.error ?? visits.error;

  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Settings" onClick={() => goBack("/settings")} />
        <div className="bar-title center">
          <div className="title">Faces</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>
      {!admin && <p className="hint settings-loading">Only an admin can name faces.</p>}
      {error && <p className="settings-banner error" role="alert">{error}</p>}

      {admin && (
        <Group
          title="People"
          footer="Name a few clear faces of each person. Porchlight then puts their name on their visits, on the cameras that recognise faces."
        >
          {known.map((p) => (
            <Row key={p.id} leading={<Face id={p.faces?.[0]} />} label={p.name} detail={examples(p)} href={`/settings/faces/${encodeURIComponent(p.id)}`} />
          ))}
          {!known.length && <Row label="No one named yet" detail="Tap a face below to start." />}
          {ignored && <Row leading={<Face id={ignored.faces?.[0]} />} label="Not a person" detail={examples(ignored)} href={`/settings/faces/${encodeURIComponent(ignored.id)}`} />}
        </Group>
      )}

      {admin && (
        <Group title="Who's this?" footer="Visits from the last 7 days with faces Porchlight couldn't name. Close-ups are kept 14 days unless named.">
          {!visits.data && !visits.error && <Row label="Loading…" />}
          {visits.data?.length === 0 && <Row label="Nothing to name" detail="New faces show up here a minute after each visit." />}
          {visits.data?.map((v) => (
            <button key={v.track} type="button" className="row row-tap face-visit" onClick={() => setNaming(v)}>
              <span className="face-strip">
                {v.faces.slice(0, 4).map((f) => (
                  <img key={f.id} className="face" src={facesApi.crop(f.id)} alt="" loading="lazy" />
                ))}
              </span>
              <span className="row-text">
                <span className="row-detail">
                  {v.cameraName} · <span className="mono">{dayLabel(v.t)} {clock(v.t)}</span>
                </span>
              </span>
            </button>
          ))}
        </Group>
      )}

      {naming && (
        <FaceSheet
          image={facesApi.crop(naming.faces[0].id)}
          ids={naming.faces.map((f) => f.id)}
          people={people.data ?? []}
          current={null}
          onDone={reload}
          onClose={() => setNaming(null)}
        />
      )}
    </div>
  );
}

export function FacePersonPage({ id }: { id: string }) {
  const people = useData("faces:people", facesApi.people);
  const fam = useData("familiar", familiar.get);
  const p = people.data?.find((x) => x.id === id);
  const [name, setName] = useState<string | null>(null);
  const { busy, error, run: act } = useAction();
  const [confirm, setConfirm] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);

  useEffect(() => {
    document.title = `${p?.name ?? "Face"} · Porchlight`;
  }, [p?.name]);

  const run = (fn: () => Promise<unknown>, after?: () => void) =>
    act(async () => {
      await fn();
      after?.();
      await people.reload();
    });

  return (
    <div className="page settings-page">
      <header className="bar">
        <BackButton label="Back to Faces" onClick={() => goBack("/settings/faces")} />
        <div className="bar-title center">
          <div className="title">{p?.name ?? "Face"}</div>
        </div>
        <span className="icon-button" aria-hidden="true" />
      </header>
      {error && <p className="settings-banner error" role="alert">{error}</p>}
      {people.data && !p && (
        <p className="hint settings-loading">
          This person is gone. <Link href="/settings/faces">Back to Faces</Link>
        </p>
      )}
      {p && (
        <>
          {!p.ignore && (
            <Group>
              <form
                className="row row-field"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (name?.trim()) run(() => facesApi.rename(p.id, name.trim()), () => setName(null));
                }}
              >
                <span className="row-label">Name</span>
                <input value={name ?? p.name} maxLength={40} onChange={(e) => setName(e.target.value)} enterKeyHint="done" />
                {name !== null && name.trim() !== p.name && (
                  <button type="submit" className="row-action accent" disabled={busy || !name.trim()}>
                    Save
                  </button>
                )}
              </form>
            </Group>
          )}
          {!p.ignore && fam.data && (
            <Group footer="Anyone who turns on “Don't alert me when only family is seen” isn't alerted when everyone recognised is family. Never for smoke or CO alarms.">
              <Row
                label="Family"
                control={
                  <Switch
                    label="Family"
                    checked={fam.data.family.includes(p.id)}
                    disabled={busy}
                    onChange={(on) => {
                      // shown at once; reloaded after, so a failed save puts back what the server has
                      fam.setData({ ...fam.data!, family: on ? [...fam.data!.family, p.id] : fam.data!.family.filter((x) => x !== p.id) });
                      act(() => familiar.setFamily(p.id, on)).finally(() => fam.reload());
                    }}
                  />
                }
              />
            </Group>
          )}
          <Group
            title={p.ignore ? "Faces that aren't people" : "Faces"}
            footer={p.ignore ? "Faces like these are left unnamed." : "The faces Porchlight compares new visits with. Pick any that aren't them to take them out."}
          >
            <div className="face-grid">
              {(p.faces ?? []).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`face-button${picked.includes(f) ? " picked" : ""}`}
                  aria-pressed={picked.includes(f)}
                  aria-label="Pick this face"
                  onClick={() => setPicked(picked.includes(f) ? picked.filter((x) => x !== f) : [...picked, f])}
                >
                  <img className="face face-md" src={facesApi.crop(f)} alt="" loading="lazy" />
                </button>
              ))}
              {!p.faces?.length && <span className="muted small">No faces left.</span>}
            </div>
            {picked.length > 0 && (
              <Row
                label={`Take out ${picked.length} ${picked.length === 1 ? "face" : "faces"}`}
                tone="danger"
                disabled={busy}
                onClick={() => run(() => facesApi.unname(picked), () => setPicked([]))}
              />
            )}
          </Group>
          <Group>
            {confirm ? (
              <Row label={`Forget ${p.ignore ? "these faces" : p.name}`} tone="danger" disabled={busy} onClick={() => run(() => facesApi.remove(p.id), () => goBack("/settings/faces"))} />
            ) : (
              <Row label={p.ignore ? "Forget these faces" : "Forget this person"} tone="danger" onClick={() => setConfirm(true)} />
            )}
          </Group>
        </>
      )}
    </div>
  );
}

function Face({ id }: { id?: string }) {
  return id ? <img className="face face-sm" src={facesApi.crop(id)} alt="" loading="lazy" /> : <span className="face face-sm" />;
}

const examples = (p: FacePerson) => `${p.faces?.length ?? 0} ${p.faces?.length === 1 ? "face" : "faces"}`;
