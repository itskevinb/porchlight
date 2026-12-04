import { useMemo, useState } from "react";
import { api, useData, type Moment } from "./api";

const PAGE = 50;

/**
 * Newest page of moments (refreshed every 30 s) plus older pages loaded on demand with `before`.
 * `markSeen` updates the local copy after a successful POST, so the list doesn't wait for the next refresh.
 */
export function usePagedMoments(camera?: string) {
  const first = useData(`moments:${camera ?? "all"}`, () => api.moments({ camera, limit: PAGE }), 30_000);
  const [older, setOlder] = useState<Moment[]>([]);
  const [olderState, setOlderState] = useState<"idle" | "loading" | "done" | "error">("idle");

  const moments = useMemo(() => {
    const seen = new Set<string>();
    return [...(first.data ?? []), ...older].filter((m) => !seen.has(m.id) && seen.add(m.id));
  }, [first.data, older]);

  const hasMore = olderState !== "done" && (first.data?.length ?? 0) >= PAGE;

  async function loadOlder() {
    const oldest = moments.at(-1);
    if (!oldest || olderState === "loading") return;
    setOlderState("loading");
    try {
      const page = await api.moments({ camera, before: oldest.start, limit: PAGE });
      setOlder((o) => [...o, ...page]);
      setOlderState(page.length < PAGE ? "done" : "idle");
    } catch {
      setOlderState("error");
    }
  }

  function markSeen(ids: string[]) {
    const set = new Set(ids);
    const seen = (list: Moment[]) => list.map((m) => (set.has(m.id) ? { ...m, reviewed: true } : m));
    first.setData((d) => d && seen(d));
    setOlder(seen);
  }

  function remove(ids: string[]) {
    const gone = new Set(ids);
    first.setData((d) => d && d.filter((m) => !gone.has(m.id)));
    setOlder((o) => o.filter((m) => !gone.has(m.id)));
  }

  return {
    remove,
    moments,
    loading: !first.data && !first.error,
    error: first.data ? null : first.error,
    hasMore,
    olderState,
    loadOlder,
    markSeen,
  };
}
