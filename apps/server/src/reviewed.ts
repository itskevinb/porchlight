import { loadJson, saveJson } from "./jsonfile.js";

// Which moments have been seen. id → when it was marked.
const KEEP_SECONDS = 30 * 86400;

export class ReviewedStore {
  private map = new Map<string, number>();

  constructor(private file: string | null) {
    if (!file) return;
    for (const [id, at] of Object.entries(loadJson<Record<string, number>>(file) ?? {})) this.map.set(id, at);
  }

  has(id: string): boolean {
    return this.map.has(id);
  }

  mark(ids: string[], now = Date.now() / 1000): void {
    for (const id of ids) this.map.set(id, now);
    if (!this.file) return;
    for (const [id, at] of this.map) if (at < now - KEEP_SECONDS) this.map.delete(id);
    saveJson(this.file, Object.fromEntries(this.map));
  }
}
