import { useEffect, useState } from "react";
import { faces as facesApi, type FacePerson } from "../api";
import { Group, Row, initial } from "./SettingsUi";

// "Who's this?": names every face of one visit (a detector track) as an existing person, a new one, or "Not a person"
// (a decoration's face: it stops showing up as unnamed and never shows as a name).

export function FaceSheet({
  image,
  ids,
  people,
  current,
  onDone,
  onClose,
}: {
  image: string;
  ids: string[];
  people: FacePerson[];
  current: string | null; // who it is now (a person id)
  onDone: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onClose]);

  async function run(to: { person: string } | { name: string; ignore?: boolean } | "delete") {
    setBusy(true);
    setError(null);
    try {
      if (to === "delete") await facesApi.delete(ids);
      else await facesApi.name(ids, to);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const named = people.filter((p) => !p.ignore);
  const ignored = people.find((p) => p.ignore);
  return (
    <div className="sheet-backdrop" onClick={onClose} role="presentation">
      <div className="sheet" role="dialog" aria-modal="true" aria-label="Who's this?" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <img className="face face-lg" src={image} alt="" />
          <div>
            <div className="title">Who's this?</div>
            <div className="muted small">{ids.length > 1 ? `Names all ${ids.length} faces from this visit.` : "Names this face."} Their other visits are matched from it.</div>
          </div>
        </div>
        {error && <p className="settings-banner error" role="alert">{error}</p>}
        {named.length > 0 && (
          <Group>
            {named.map((p) => (
              <Row key={p.id} leading={initial(p.name)} label={p.name} value={p.id === current ? "Now" : undefined} disabled={busy} onClick={() => run({ person: p.id })} />
            ))}
          </Group>
        )}
        <Group>
          <form
            className="row row-field"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim()) run({ name: name.trim() });
            }}
          >
            <span className="row-label">New person</span>
            <input value={name} placeholder="Name" maxLength={40} onChange={(e) => setName(e.target.value)} enterKeyHint="done" />
            <button type="submit" className="row-action accent" disabled={busy || !name.trim()}>
              Save
            </button>
          </form>
          <Row label="Not a person" detail="A decoration, a picture, a reflection" disabled={busy} onClick={() => run(ignored ? { person: ignored.id } : { name: "Not a person", ignore: true })} />
        </Group>
        <Group footer={confirmDelete ? "Their close-ups are deleted from Porchlight. The visit itself stays in Moments." : undefined}>
          {confirmDelete ? (
            <Row label={ids.length > 1 ? `Delete ${ids.length} faces` : "Delete this face"} tone="danger" disabled={busy} onClick={() => run("delete")} />
          ) : (
            <Row label={ids.length > 1 ? "Delete these faces" : "Delete this face"} tone="danger" detail="A stranger, or a bad picture" onClick={() => setConfirmDelete(true)} />
          )}
          <Row label="Cancel" onClick={onClose} />
        </Group>
      </div>
    </div>
  );
}
