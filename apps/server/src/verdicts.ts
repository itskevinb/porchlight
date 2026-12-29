import { loadJson, saveJson } from "./jsonfile.js";

// What the second-stage check (Claude) concluded about one moment. "hushed" demotes a moment: it stays in
// Moments, dimmed, with the reason. It is never deleted or hidden (phase 0: the verifier drops ~8% of real people).
export interface Verdict {
  status: "verified" | "hushed" | "unsure" | "failed";
  checked: string; // the label that was checked ("person")
  actual: string; // what Claude says is really there
  description: string;
  model: string;
  at: number; // epoch seconds
  retryAt?: number;
  retryTrack?: string; // May differ from the retained verdict track during a re-check.
  attempts?: number;
  track?: string; // the detection that was checked (MomentSource VerifyInput.key)
  checks?: number; // Claude calls that ended in a verdict for this moment (re-checks are capped)
  recheckAttempts?: number; // failed re-checks since the last good verdict (a failed re-check keeps that verdict)
  extra?: true; // a person track's own check (verifier.ts trackVerdictId), not a moment's
  otherKind?: true; // hushed because Claude saw a real thing of another kind (is_real true, verifier.ts otherKindOf)
}

const KEEP_SECONDS = 30 * 86400;

/** JSON file store, written atomically. Small (a few thousand entries) and only touched by the verifier loop. */
export class VerdictStore {
  private map = new Map<string, Verdict>();

  constructor(private file: string | null) {
    if (!file) return;
    for (const [id, v] of Object.entries(loadJson<Record<string, Verdict>>(file) ?? {})) this.map.set(id, v);
  }

  get(id: string): Verdict | undefined {
    return this.map.get(id);
  }

  /** Stores v under id (and alsoAs, when given), with one write of the file. */
  set(id: string, v: Verdict, alsoAs?: string): void {
    this.map.set(id, v);
    if (alsoAs) this.map.set(alsoAs, v);
    this.save();
  }

  entries(): IterableIterator<[string, Verdict]> {
    return this.map.entries();
  }

  get size(): number {
    return this.map.size;
  }

  private save(): void {
    if (!this.file) return;
    const cutoff = Date.now() / 1000 - KEEP_SECONDS;
    for (const [id, v] of this.map) if (v.at < cutoff) this.map.delete(id);
    saveJson(this.file, Object.fromEntries(this.map));
  }
}
