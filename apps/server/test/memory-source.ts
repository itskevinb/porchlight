import type { Moment } from "../src/moments.js";
import type { MomentSource } from "../src/source.js";

// Moments held in memory, for tests of everything above the moment source (routes, push, auth).
export function memorySource(moments: Moment[]): MomentSource & { reviewed: string[][]; asked: string[][] } {
  const reviewed: string[][] = [];
  const asked: string[][] = [];
  return {
    reviewed,
    asked,
    async list({ after, before, limit, cameras }) {
      asked.push(cameras.map((c) => c.id));
      const ids = new Set(cameras.map((c) => c.id));
      return moments
        .filter((m) => ids.has(m.cameraId) && (after == null || m.start >= after) && (before == null || m.start < before))
        .sort((a, b) => b.start - a.start)
        .slice(0, limit);
    },
    async get(id) {
      return moments.find((m) => m.id === id) ?? null;
    },
    async markReviewed(ids) {
      reviewed.push(ids);
    },
    async media(m) {
      // the key's picture; a key the route swapped in (a push about another track) says whose it is
      const body = m.key && m.key !== m.eventIds[0] ? `jpeg-of-${m.key}` : "jpeg-bytes";
      return { response: new Response(body, { headers: { "content-type": "image/jpeg" } }) };
    },
    // A person, scored by the key detection's id length (odd 0.71, even 0.81), so tests can steer the verdict
    async verifyInput(m) {
      const key = m.eventIds[0];
      if (!key) return null;
      return { key, label: "person", score: 0.71 + (key.length % 2) * 0.1, frame: Buffer.from([0xff, 0xd8]), closeup: Buffer.from([0xff, 0xd8]) };
    },
  };
}

export const moment = (over: Partial<Moment> & Pick<Moment, "id" | "cameraId">): Moment => ({
  cameraName: over.cameraId,
  start: 100,
  end: 110,
  severity: "alert",
  reviewed: false,
  objects: ["person"],
  zones: [],
  title: "Person",
  eventIds: ["e1"],
  ...over,
});
