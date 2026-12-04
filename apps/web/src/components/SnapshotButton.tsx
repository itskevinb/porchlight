import { useEffect, useRef, useState } from "react";
import { snapTap } from "../snapshot";
import { Icon } from "./Icon";

/** The camera button over a player: saves the frame on screen (`grab`, see snapshot.ts). iOS opens the share sheet
 * only shortly after a tap; if grabbing took too long, a note asks for one more tap, which shares the same picture. */
export function SnapshotButton({ grab, disabled = false }: { grab: () => Promise<File>; disabled?: boolean }) {
  const [state, setState] = useState<"idle" | "busy" | "again" | "failed">("idle");
  const held = useRef<File | null>(null);
  useEffect(() => {
    if (state !== "again" && state !== "failed") return;
    const t = setTimeout(() => {
      held.current = null;
      setState("idle");
    }, 8000);
    return () => clearTimeout(t);
  }, [state]);

  async function snap() {
    setState("busy");
    const r = await snapTap(held.current, grab);
    held.current = r.held;
    setState(r.state);
  }

  const note = state === "again" ? "Tap again to save" : state === "failed" ? "Couldn't take a snapshot" : null;
  return (
    <>
      {note && (
        <span className="snapshot-note" role="status">
          {note}
        </span>
      )}
      <button type="button" className="icon-button solid" aria-label={state === "again" ? "Tap again to save the snapshot" : "Snapshot"} disabled={disabled || state === "busy"} onClick={snap}>
        <Icon name="camera" size={20} />
      </button>
    </>
  );
}
