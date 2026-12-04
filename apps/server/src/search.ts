// Visual search: the CLIP service on the reference install (services/search, 127.0.0.1:8092) ranks detector close-ups against a
// text query. Everything runs in the house, so indoor cameras are searchable (no frames leave it).

export interface SearchHit {
  id: string; // detector track id
  camera: string;
  start: number;
  score: number; // cosine similarity, ~0.2-0.35 for a good match
}

/** How one phrase scores across a camera's close-ups (watches.ts judges a match against the camera's usual scores). */
export interface Spread {
  mean: number;
  sd: number;
  n: number;
}

export type SearchFn = ((q: { text: string; after: number; before: number; cameras: string[]; k: number }) => Promise<SearchHit[]>) & {
  /** Close-ups that look like this track's own close-up (the track left out). Null when it isn't indexed. */
  similar?: (q: { id: string; after: number; before: number; cameras: string[]; k: number }) => Promise<SearchHit[] | null>;
  /** Each track's score for each text; `missing` = tracks not indexed yet. */
  score?: (texts: string[], ids: string[]) => Promise<{ scores: Record<string, number[]>; missing: string[] }>;
  /** Per text, per camera: the spread of its scores since `after`. */
  spread?: (texts: string[], after: number, cameras?: string[]) => Promise<Record<string, Spread>[]>;
  /** Close-up vectors (unit length) by track; ones not indexed yet are embedded from their crop (`crops`: snapshot path). */
  vectors?: (ids: string[], crops: Record<string, string>) => Promise<Record<string, number[]>>;
};

export class SearchUnavailable extends Error {}

export function searchClient(url: string, timeoutMs = 8000): SearchFn {
  const base = url.replace(/\/$/, "");
  async function post<T>(path: string, body: object, ok404 = false): Promise<T | null> {
    let r: Response;
    try {
      r = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new SearchUnavailable("Search isn't running");
    }
    if (ok404 && r.status === 404) return null;
    if (!r.ok) throw new SearchUnavailable(`Search answered ${r.status}`);
    return (await r.json()) as T;
  }
  const fn: SearchFn = async ({ text, after, before, cameras, k }) =>
    (await post<{ hits: SearchHit[] }>("/search", { q: text, after, before, cameras, k }))!.hits;
  fn.similar = async (q) => (await post<{ hits: SearchHit[] }>("/similar", q, true))?.hits ?? null;
  fn.score = async (texts, ids) => (await post<{ scores: Record<string, number[]>; missing: string[] }>("/score", { texts, ids }))!;
  fn.vectors = async (ids, crops) => {
    const raw = (await post<{ vectors: Record<string, string> }>("/vectors", { ids, crops }))!.vectors;
    const out: Record<string, number[]> = {};
    for (const [id, b64] of Object.entries(raw)) out[id] = [...halfs(Buffer.from(b64, "base64"))];
    return out;
  };
  fn.spread = async (texts, after, cameras) => (await post<{ spread: Record<string, Spread>[] }>("/spread", { texts, after, cameras }))!.spread;
  return fn;
}

/** float16 little-endian → numbers (the search service sends vectors as half floats). */
function* halfs(b: Buffer): Generator<number> {
  for (let i = 0; i + 1 < b.length; i += 2) {
    const h = b.readUInt16LE(i);
    const s = h & 0x8000 ? -1 : 1;
    const e = (h >> 10) & 0x1f;
    const f = h & 0x3ff;
    yield e === 0 ? s * 2 ** -14 * (f / 1024) : e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024);
  }
}
