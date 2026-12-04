import { useEffect, useRef, useState, type PointerEvent } from "react";
import { api, media, useCameras, type Zone } from "../api";
import { Icon } from "../components/Icon";
import { BackButton } from "../components/Nav";
import { arrows, flip } from "../lines";
import { goBack } from "../router";

// Zone editor. Zones are polygons in normalised frame coordinates, drawn on a still from the stream the detector
// reads. An object is "in" a zone where its feet are (bottom-centre of its box), as in services/detect. A line is two
// taps; crossing it (feet again) can alert, both ways or one way (the arrow shows which, src/lines.ts).

const LABELS = ["person", "dog", "cat", "animal", "car"];
const SENSITIVITY = [
  ["normal", "Normal"],
  ["high", "High"],
  ["highest", "Highest"],
] as const;
const COLORS = [
  "#ff8a3d",
  "#5ab0ff",
  "#7ee08a",
  "#e57cff",
  "#ffd75a",
  "#ff6b81",
];

// how each kind looks on the picture: ignore areas grey and dashed, privacy areas near-black (still see-through enough
// to place the corners on the neighbour's window)
const MASK_GREY = "#9aa3ad";
const fillOf = (z: Zone, i: number) => (z.kind === "privacy" ? "#000000" : z.kind === "mask" ? MASK_GREY : COLORS[i % COLORS.length]);
const opacityOf = (z: Zone, selected: boolean) =>
  z.kind === "privacy" ? (selected ? 0.72 : 0.9) : z.kind === "mask" ? (selected ? 0.55 : 0.4) : selected ? 0.28 : 0.12;

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const round = (v: number) => Math.round(v * 10000) / 10000;

function newId(zones: Zone[], prefix = "zone"): string {
  for (let i = 1; ; i++)
    if (!zones.some((z) => z.id === `${prefix}_${i}`)) return `${prefix}_${i}`;
}

export function ZonesPage({ id }: { id: string }) {
  const cameras = useCameras();
  const camera = cameras.find((c) => c.id === id);
  const [zones, setZones] = useState<Zone[] | null>(null);
  const [sel, setSel] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<{
    kind: "idle" | "saving" | "saved" | "error";
    text?: string;
  }>({ kind: "idle" });
  const [stamp, setStamp] = useState(() => Date.now());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [aspect, setAspect] = useState(16 / 9); // the still's width / height: line arrows look square to the line
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<number | null>(null);

  useEffect(() => {
    document.title = `Zones · ${camera?.name ?? "Porchlight"}`;
  }, [camera]);

  useEffect(() => {
    api
      .zones(id)
      .then((z) => setZones(z))
      .catch((e) => setLoadError(e instanceof Error ? e.message : String(e)));
  }, [id]);

  const zone = zones?.[sel];

  function update(fn: (z: Zone) => Zone) {
    if (!zones || !zone) return;
    setZones(zones.map((z, i) => (i === sel ? fn(z) : z)));
    setDirty(true);
    setStatus({ kind: "idle" });
  }

  function at(e: PointerEvent): [number, number] | null {
    const r = box.current?.getBoundingClientRect();
    if (!r) return null;
    return [
      round(clamp((e.clientX - r.left) / r.width)),
      round(clamp((e.clientY - r.top) / r.height)),
    ];
  }

  function addPoint(e: PointerEvent<HTMLDivElement>) {
    if (!zone || drag.current !== null) return;
    if (zone.kind === "line" && zone.points.length >= 2) return; // a line has its two ends: drag them, or Clear
    const p = at(e);
    if (p) update((z) => ({ ...z, points: [...z.points, p] }));
  }

  function startDrag(i: number, e: PointerEvent<HTMLButtonElement>) {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = i;
  }

  function moveDrag(e: PointerEvent<HTMLButtonElement>) {
    if (drag.current === null) return;
    const p = at(e);
    const i = drag.current;
    if (p)
      update((z) => ({
        ...z,
        points: z.points.map((q, j) => (j === i ? p : q)),
      }));
  }

  function endDrag(e: PointerEvent<HTMLButtonElement>) {
    e.stopPropagation();
    drag.current = null;
  }

  function addZone() {
    if (!zones) return;
    const z: Zone = {
      id: newId(zones),
      kind: "zone",
      name: `Zone ${zones.length + 1}`,
      points: [],
      labels: [],
      alert: false,
      minSize: 0,
      dwellSeconds: 0,
      sensitivity: "normal",
    };
    setZones([...zones, z]);
    setSel(zones.length);
    setDirty(true);
  }

  function addLine() {
    if (!zones) return;
    const z: Zone = {
      id: newId(zones, "line"),
      kind: "line",
      name: `Line ${zones.filter((x) => x.kind === "line").length + 1}`,
      points: [],
      labels: [],
      alert: true,
      minSize: 0,
      dwellSeconds: 0,
      sensitivity: "normal",
      direction: "both",
    };
    setZones([...zones, z]);
    setSel(zones.length);
    setDirty(true);
  }

  function removeZone() {
    if (!zones || !zone) return;
    setZones(zones.filter((_, i) => i !== sel));
    setSel(Math.max(0, sel - 1));
    setDirty(true);
  }

  const problems = (zones ?? []).flatMap((z) => [
    ...(z.kind === "line"
      ? z.points.length !== 2
        ? [`${z.name || "A line"} needs its 2 ends`]
        : []
      : z.points.length < 3
        ? [`${z.name || "A zone"} needs at least 3 corners`]
        : []),
    ...(!z.name.trim() ? ["Every zone needs a name"] : []),
  ]);

  async function save() {
    if (!zones || problems.length) return;
    setStatus({ kind: "saving" });
    try {
      setZones(
        await api.saveZones(
          id,
          zones.map((z) => ({ ...z, name: z.name.trim() })),
        ),
      );
      setDirty(false);
      setStatus({
        kind: "saved",
        text: "Saved. The detector uses them within seconds.",
      });
    } catch (e) {
      setStatus({
        kind: "error",
        text: e instanceof Error ? e.message : String(e),
      });
    }
  }

  return (
    <div className="page">
      <header className="bar">
        <BackButton
          label="Back to camera"
          onClick={() => goBack(`/camera/${encodeURIComponent(id)}`)}
        />
        <div className="bar-title center">
          <div className="title">Zones</div>
          <div className="mono muted tiny">{camera?.name ?? " "}</div>
        </div>
        <button
          type="button"
          className="icon-button"
          onClick={() => setStamp(Date.now())}
          aria-label="New picture"
        >
          <Icon name="retry" size={20} />
        </button>
      </header>

      <div className="zone-stage" ref={box} onPointerDown={addPoint}>
        {camera?.detect && (
          <img
            src={`${media.frame(camera.detect)}&t=${stamp}`}
            alt={`${camera.name} still`}
            draggable={false}
            onLoad={(e) => {
              const im = e.currentTarget;
              if (im.naturalWidth && im.naturalHeight)
                setAspect(im.naturalWidth / im.naturalHeight);
            }}
          />
        )}
        <svg viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
          {(zones ?? []).map((z, i) =>
            z.kind === "line" ? (
              <g key={z.id} opacity={i === sel ? 1 : 0.65}>
                {z.points.length === 2 && (
                  <line
                    x1={z.points[0][0]}
                    y1={z.points[0][1]}
                    x2={z.points[1][0]}
                    y2={z.points[1][1]}
                    stroke={COLORS[i % COLORS.length]}
                    strokeWidth={i === sel ? 4 : 3}
                    strokeLinecap="round"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
                {z.points.length === 2 &&
                  arrows(z.points[0], z.points[1], z.direction, aspect).map(
                    (r, k) => (
                      <g key={k} data-arrow={z.direction ?? "both"}>
                        <line
                          x1={r.from[0]}
                          y1={r.from[1]}
                          x2={r.to[0]}
                          y2={r.to[1]}
                          stroke="#ffffff"
                          strokeWidth={2.5}
                          vectorEffect="non-scaling-stroke"
                        />
                        <polygon
                          points={r.head.map((p) => p.join(",")).join(" ")}
                          fill="#ffffff"
                        />
                      </g>
                    ),
                  )}
              </g>
            ) : (
            <polygon
              key={z.id}
              points={z.points.map((p) => p.join(",")).join(" ")}
              fill={fillOf(z, i)}
              fillOpacity={opacityOf(z, i === sel)}
              stroke={z.kind === "privacy" ? "#ffffff" : z.kind === "mask" ? "#d5dae0" : COLORS[i % COLORS.length]}
              strokeDasharray={z.kind !== "zone" ? "4 3" : undefined}
              strokeOpacity={i === sel ? 1 : 0.6}
              strokeWidth={i === sel ? 2.5 : 1.5}
              vectorEffect="non-scaling-stroke"
            />
            ),
          )}
          {zone && zone.minSize > 0 && zone.points.length >= 3 && (
            // how tall the smallest counted object is, standing at the zone's centre
            <rect
              x={
                zone.points.reduce((a, p) => a + p[0], 0) / zone.points.length -
                0.006
              }
              y={
                zone.points.reduce((a, p) => a + p[1], 0) / zone.points.length -
                zone.minSize / 2
              }
              width={0.012}
              height={zone.minSize}
              fill="#ffffff"
              fillOpacity={0.85}
            />
          )}
        </svg>
        {zone?.points.map((p, i) => (
          <button
            key={i}
            type="button"
            className="zone-handle"
            style={{
              left: `${p[0] * 100}%`,
              top: `${p[1] * 100}%`,
              borderColor: COLORS[sel % COLORS.length],
            }}
            aria-label={
              zone.kind === "line"
                ? `${i === 0 ? "First" : "Second"} end`
                : `Corner ${i + 1}`
            }
            onPointerDown={(e) => startDrag(i, e)}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          />
        ))}
      </div>
      <p className="hint zone-hint">
        {!zone
          ? "Pick a zone below, or add one."
          : zone.kind === "line"
            ? zone.points.length < 2
              ? `Tap the picture for the line's ${zone.points.length ? "second" : "first"} end. What counts is where an object's feet cross it.`
              : "Drag an end to move it. The arrow shows which way a crossing counts."
            : "Tap the picture to add a corner; drag a corner to move it. What counts is where an object's feet are."}
      </p>

      {loadError && (
        <p className="hint error-text">Can't load zones: {loadError}</p>
      )}

      {zones && (
        <section className="zone-panel">
          <div className="filters" role="group" aria-label="Zones">
            {zones.map((z, i) => (
              <button
                key={z.id}
                type="button"
                className="filter"
                aria-pressed={i === sel}
                onClick={() => setSel(i)}
              >
                <span
                  className="zone-swatch"
                  style={{
                    background: fillOf(z, i),
                  }}
                />
                {z.name || "Unnamed"}
              </button>
            ))}
            <button type="button" className="filter" onClick={addZone}>
              <Icon name="plus" size={14} /> New zone
            </button>
            <button type="button" className="filter" onClick={addLine}>
              <Icon name="plus" size={14} /> New line
            </button>
          </div>

          {zone && (
            <div className="zone-form">
              <label className="zone-field">
                <span className="muted small">Name</span>
                <input
                  value={zone.name}
                  maxLength={40}
                  onChange={(e) =>
                    update((z) => ({ ...z, name: e.target.value }))
                  }
                />
              </label>

              {zone.kind !== "line" && (
              <div className="zone-field">
                <span className="muted small">Type</span>
                <div className="filters" role="group" aria-label="Zone type">
                  <button
                    type="button"
                    className="filter"
                    aria-pressed={zone.kind === "zone"}
                    onClick={() => update((z) => ({ ...z, kind: "zone" }))}
                  >
                    Zone
                  </button>
                  <button
                    type="button"
                    className="filter"
                    aria-pressed={zone.kind === "mask"}
                    onClick={() =>
                      update((z) => ({ ...z, kind: "mask", alert: false }))
                    }
                  >
                    Ignore
                  </button>
                  <button
                    type="button"
                    className="filter"
                    aria-pressed={zone.kind === "privacy"}
                    onClick={() =>
                      update((z) => ({ ...z, kind: "privacy", alert: false }))
                    }
                  >
                    Privacy (blacked out)
                  </button>
                </div>
                {zone.kind === "mask" && (
                  <span className="muted small">
                    Motion here never wakes the detector, and anything mostly
                    inside it is dropped: swaying decorations, flags, the
                    camera's clock. Someone walking past still counts.
                  </span>
                )}
                {zone.kind === "privacy" && (
                  <span className="muted small">
                    For what isn't yours to watch, like a neighbour's window.
                    Ignored like an ignore area, and black in snapshots,
                    close-ups, alert pictures, clips and shared links. Live view
                    and playback draw it black over the picture. The recording
                    itself, Apple Home, the wall panels and Home Assistant still
                    see it as it is.
                  </span>
                )}
              </div>
              )}

              {zone.kind === "line" && (
                <div className="zone-field">
                  <span className="muted small">Direction</span>
                  <div className="filters" role="group" aria-label="Direction">
                    <button
                      type="button"
                      className="filter"
                      aria-pressed={(zone.direction ?? "both") === "both"}
                      onClick={() => update((z) => ({ ...z, direction: "both" }))}
                    >
                      Both ways
                    </button>
                    <button
                      type="button"
                      className="filter"
                      aria-pressed={(zone.direction ?? "both") !== "both"}
                      onClick={() =>
                        update((z) => ({
                          ...z,
                          direction:
                            (z.direction ?? "both") === "both" ? "right" : z.direction,
                        }))
                      }
                    >
                      One way
                    </button>
                    {(zone.direction ?? "both") !== "both" && (
                      <button
                        type="button"
                        className="filter"
                        onClick={() =>
                          update((z) => ({ ...z, direction: flip(z.direction) }))
                        }
                      >
                        <Icon name="retry" size={14} /> Flip arrow
                      </button>
                    )}
                  </div>
                  <span className="muted small">
                    {(zone.direction ?? "both") === "both"
                      ? "Crossing either way counts."
                      : "Only crossing the way the arrow points counts: toward the door, not back out."}
                  </span>
                </div>
              )}

              {zone.kind !== "mask" && (
                <>
                  <div className="zone-field">
                    <span className="muted small">Counts</span>
                    <div
                      className="filters"
                      role="group"
                      aria-label="Which objects count"
                    >
                      <button
                        type="button"
                        className="filter"
                        aria-pressed={zone.labels.length === 0}
                        onClick={() => update((z) => ({ ...z, labels: [] }))}
                      >
                        Everything
                      </button>
                      {LABELS.map((l) => (
                        <button
                          key={l}
                          type="button"
                          className="filter"
                          aria-pressed={zone.labels.includes(l)}
                          onClick={() =>
                            update((z) => ({
                              ...z,
                              labels: z.labels.includes(l)
                                ? z.labels.filter((x) => x !== l)
                                : [...z.labels, l],
                            }))
                          }
                        >
                          {l}
                        </button>
                      ))}
                    </div>
                  </div>

                  {zone.kind === "zone" && (
                  <label className="zone-field">
                    <span className="muted small">
                      Smallest object that counts:{" "}
                      {zone.minSize > 0
                        ? `${Math.round(zone.minSize * 100)}% of the picture's height`
                        : "any size"}
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={0.4}
                      step={0.01}
                      value={zone.minSize}
                      onChange={(e) =>
                        update((z) => ({
                          ...z,
                          minSize: Number(e.target.value),
                        }))
                      }
                    />
                    <span className="muted small">
                      Closer things look bigger. Use this when near and far
                      share the same spot in the picture (a driveway in front of
                      the street): the white bar shows the cut-off height.
                    </span>
                  </label>
                  )}

                  {zone.kind === "zone" && (
                  <div className="zone-field">
                    <span className="muted small">Sensitivity</span>
                    <div
                      className="filters"
                      role="group"
                      aria-label="Sensitivity"
                    >
                      {SENSITIVITY.map(([v, label]) => (
                        <button
                          key={v}
                          type="button"
                          className="filter"
                          aria-pressed={(zone.sensitivity ?? "normal") === v}
                          onClick={() =>
                            update((z) => ({ ...z, sensitivity: v }))
                          }
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <span className="muted small">
                      {(zone.sensitivity ?? "normal") === "normal"
                        ? "Things here count when the detector is as sure as anywhere else on this camera."
                        : `Fainter or half-hidden things count here too (${zone.sensitivity === "high" ? "15" : "25"} points less sure than elsewhere): a gate, a dark corner. More false ones get checked by Claude outdoors.`}
                    </span>
                  </div>
                  )}

                  <button
                    type="button"
                    className="zone-toggle"
                    role="switch"
                    aria-checked={zone.alert}
                    onClick={() => update((z) => ({ ...z, alert: !z.alert }))}
                  >
                    <span className="zone-switch" aria-hidden="true" />
                    <span>
                      <strong>{zone.kind === "line" ? "Alert line" : "Alert zone"}</strong>
                      <span className="muted small block">
                        {zone.kind === "line"
                          ? zone.alert
                            ? "Crossing it makes an alert. With any alert zone or line set, only those alert on this camera."
                            : "Off: crossings are only noted on the moment."
                          : zone.alert
                            ? "People (and cars) here make an alert. With any alert zone or line set, only those alert on this camera."
                            : "Off: this zone only labels moments."}
                      </span>
                    </span>
                  </button>

                  {zone.alert && zone.kind === "zone" && (
                    <label className="zone-field">
                      <span className="muted small">
                        Alert after it stays:{" "}
                        {zone.dwellSeconds > 0
                          ? `${zone.dwellSeconds} s`
                          : "at once"}
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={60}
                        step={5}
                        value={zone.dwellSeconds}
                        onChange={(e) =>
                          update((z) => ({
                            ...z,
                            dwellSeconds: Number(e.target.value),
                          }))
                        }
                      />
                      <span className="muted small">
                        A car parking stays; passing traffic doesn't.
                      </span>
                    </label>
                  )}
                </>
              )}

              <div className="zone-buttons">
                <button
                  type="button"
                  className="ghost-button"
                  disabled={!zone.points.length}
                  onClick={() =>
                    update((z) => ({ ...z, points: z.points.slice(0, -1) }))
                  }
                >
                  {zone.kind === "line" ? "Undo end" : "Undo corner"}
                </button>
                <button
                  type="button"
                  className="ghost-button"
                  disabled={!zone.points.length}
                  onClick={() => update((z) => ({ ...z, points: [] }))}
                >
                  Clear
                </button>
                <button
                  type="button"
                  className="ghost-button danger"
                  onClick={removeZone}
                >
                  <Icon name="trash" size={14} />{" "}
                  {zone.kind === "line" ? "Delete line" : "Delete zone"}
                </button>
              </div>
            </div>
          )}

          <div className="zone-save">
            <button
              type="button"
              className="primary-button"
              disabled={
                !dirty || problems.length > 0 || status.kind === "saving"
              }
              onClick={save}
            >
              {status.kind === "saving" ? "Saving…" : "Save zones"}
            </button>
            <span
              className={
                status.kind === "error" ? "small error-text" : "small muted"
              }
            >
              {problems[0] ?? status.text ?? (dirty ? "Unsaved changes" : "")}
            </span>
          </div>
        </section>
      )}
    </div>
  );
}
