// Face recognition (services/search/faces.py, on cameras with "faces": true): which named person a detector track is.
// The service matches tracks against the faces an admin named; this keeps its track -> person map in memory so listing
// moments never waits on it (refreshed every 15 s and right after any naming). Everything stays in the house.

export interface FaceMatch {
  person: string;
  name: string;
  ignore: boolean; // "Not a person" (a decoration's face): never shown as a name
  score: number;
  /** How far ahead of the next named person (absent from an older face service: never confident, familiar.ts). */
  margin?: number;
}

export interface FaceRow {
  id: string;
  track: string;
  camera: string;
  t: number;
  w: number; // width in pixels at full resolution
  example: string | null; // the person this face is a named example of
  person: string | null; // the person it is, named or matched
}

export interface Person {
  id: string;
  name: string;
  ignore: boolean;
  faces: string[];
}

export class FacesUnavailable extends Error {}

const KEEP = 14 * 86400;

export class FaceService {
  private matches = new Map<string, FaceMatch>();
  /** The face service's own bar for a name (its model's), once it has said. */
  threshold: number | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private url: string, private timeoutMs = 8000) {
    this.url = url.replace(/\/$/, "");
  }

  /** Polls the matches; resolves once the first answer (or failure) is in. */
  start(everyMs = 15_000): Promise<void> {
    this.timer = setInterval(() => void this.refresh(), everyMs);
    this.timer.unref();
    return this.refresh();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async refresh(): Promise<void> {
    try {
      const body = await this.get<{ matches: Record<string, FaceMatch>; threshold?: number }>(`/faces/matches?after=${Math.floor(Date.now() / 1000 - KEEP)}`);
      this.matches = new Map(Object.entries(body.matches));
      this.threshold = typeof body.threshold === "number" ? body.threshold : null;
    } catch {
      // keep the last good map: names stay on moments while the service restarts
    }
  }

  /** Named people seen in these tracks, best match first ("Not a person" left out). */
  who(tracks: string[]): string[] {
    const found = tracks.map((t) => this.matches.get(t)).filter((m): m is FaceMatch => !!m && !m.ignore);
    return [...new Set(found.sort((a, b) => b.score - a.score).map((m) => m.name))];
  }

  /** The match for one track, "Not a person" included (familiar.ts decides what counts). */
  matchOf(track: string): FaceMatch | undefined {
    return this.matches.get(track);
  }

  of(tracks: string[]) {
    return this.post<{ faces: FaceRow[] }>("/faces/of", { tracks }).then((b) => b.faces);
  }

  unnamed(after: number, cameras: string[], limit = 60) {
    const q = new URLSearchParams({ after: String(after), cameras: cameras.join(","), limit: String(limit) });
    return this.get<{ tracks: { track: string; camera: string; t: number; faces: FaceRow[] }[] }>(`/faces/unnamed?${q}`).then((b) => b.tracks);
  }

  people() {
    return this.get<{ people: Person[] }>("/faces/people").then((b) => b.people);
  }

  async name(faces: string[], to: { person: string } | { name: string; ignore?: boolean }) {
    const r = await this.post<{ person: { id: string; name: string } }>("/faces/name", { faces, ...to });
    await this.refresh();
    return r.person;
  }

  async delete(faces: string[]) {
    await this.post("/faces/delete", { faces });
    await this.refresh();
  }

  async unname(faces: string[]) {
    await this.post("/faces/unname", { faces });
    await this.refresh();
  }

  async person(id: string, change: { name: string } | { delete: true }) {
    await this.post("/faces/person", { id, ...change });
    await this.refresh();
  }

  async crop(id: string): Promise<Response> {
    try {
      return await fetch(`${this.url}/faces/crop/${encodeURIComponent(id)}.jpg`, { signal: AbortSignal.timeout(this.timeoutMs) });
    } catch {
      throw new FacesUnavailable("Face recognition isn't running");
    }
  }

  private async get<T>(path: string): Promise<T> {
    return this.answer<T>(() => fetch(this.url + path, { signal: AbortSignal.timeout(this.timeoutMs) }));
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    return this.answer<T>(() =>
      fetch(this.url + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      }),
    );
  }

  private async answer<T>(call: () => Promise<Response>): Promise<T> {
    let r: Response;
    try {
      r = await call();
    } catch {
      throw new FacesUnavailable("Face recognition isn't running");
    }
    const body = (await r.json().catch(() => ({}))) as T & { error?: string };
    if (!r.ok) throw new FaceError(r.status, body.error ?? `faces answered ${r.status}`);
    return body;
  }
}

export class FaceError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** "Person in Front porch" → "Sam in Front porch"; "Dog and person" → "Dog and Sam". */
export function titleWithNames(title: string, who: string[]): string {
  if (!who.length) return title;
  const names = who.length === 1 ? who[0] : `${who.slice(0, -1).join(", ")} and ${who.at(-1)}`;
  if (/^(Person|People)\b/.test(title)) return title.replace(/^(Person|People)\b/, names);
  return title.replace(/\b(person|people)\b/, names);
}
