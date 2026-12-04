import express, { type Request, type Router } from "express";
import { z } from "zod";
import type { Authed } from "./auth.js";
import type { CameraConfig } from "./config.js";
import { FacesUnavailable, type FaceMatch, type Person } from "./faces.js";
import { loadJson, saveJson } from "./jsonfile.js";
import type { Track } from "./grouping.js";
import { HEARD_LABELS, type Moment } from "./moments.js";
import type { Enricher, NotifyPayload } from "./notifier.js";

// Familiar faces in alerts (batch A, 2026-12): "Front porch: Sam" instead of "Person", and a per-person "don't alert me
// when only family is seen". Built on the face service's matches (faces.ts); no second recogniser, nothing leaves the
// house (rule 7: faces never go to Claude). A name only counts here when it is clearly someone: a stricter bar than the
// one that puts names on moments (score `scoreOver` above the model's own threshold, and `margin` ahead of the next
// person). Faces are matched per finished track, so at push time a name is usually not known yet (docs/batch-a/faces.md):
// the push then goes out as before, and the name appears on the moment page as it always did.

export interface FamiliarConfig {
  names: boolean; // names in push text (off: facts only, for the family filter)
  scoreOver: number;
  margin: number;
}

type People = NonNullable<NonNullable<NotifyPayload["facts"]>["people"]>;

/** A match that may name someone in an alert. "Not a person" never counts, nor a match without a margin (an older face service). */
export function confident(m: FaceMatch | undefined, threshold: number | null, c: Pick<FamiliarConfig, "scoreOver" | "margin">): m is FaceMatch {
  return !!m && !m.ignore && threshold !== null && typeof m.margin === "number" && m.score >= threshold + c.scoreOver && m.margin >= c.margin;
}

/** Who the person tracks are, confident matches only, best first; `all` when every one of them is someone. */
export function peopleIn(tracks: string[], matchOf: (t: string) => FaceMatch | undefined, threshold: number | null, c: Pick<FamiliarConfig, "scoreOver" | "margin">): People {
  const hits = tracks.map(matchOf).map((m) => (confident(m, threshold, c) ? m : null));
  const sure = hits.filter((m): m is FaceMatch => !!m).sort((a, b) => b.score - a.score);
  const ids: string[] = [];
  const names: string[] = [];
  for (const m of sure) {
    if (ids.includes(m.person)) continue;
    ids.push(m.person);
    names.push(m.name);
  }
  return { ids, names, all: tracks.length > 0 && hits.every(Boolean) };
}

export const joinNames = (n: string[]) => (n.length <= 1 ? (n[0] ?? "") : `${n.slice(0, -1).join(", ")} and ${n.at(-1)}`);

/** The push's text with the names in it: every person known, or some of them (the others still "Person"). */
export function withNames(p: NotifyPayload, cam: Pick<CameraConfig, "name">, people: People): NotifyPayload {
  const list = joinNames(people.names);
  const claude = p.status === "verified" && p.message ? ` ${p.message}` : "";
  if (people.all) {
    return { ...p, title: `${cam.name}: ${list}`, message: `${list} ${people.names.length === 1 ? "is" : "are"} at the ${cam.name}.${claude}` };
  }
  return { ...p, message: `${list} ${people.names.length === 1 ? "was" : "were"} seen here too. ${p.message}`.trim() };
}

export interface NamesEnricherOptions {
  faces: { matchOf(track: string): FaceMatch | undefined; threshold: number | null };
  tracksOf: (m: Moment) => Promise<Track[]>;
  config: FamiliarConfig;
}

/**
 * The notifier enricher: facts.people from the moment's person tracks (confident matches only; absent when no one is
 * known), and on `names` the push text too. Only on cameras that recognise faces; never on smoke / CO alarms.
 */
export function namesEnricher(o: NamesEnricherOptions): Enricher {
  return async (m, cam, p) => {
    if (!cam.faces || HEARD_LABELS.has(p.label)) return p;
    const persons = (await o.tracksOf(m)).filter((t) => t.label === "person").map((t) => t.id);
    if (!persons.length) return p;
    const people = peopleIn(persons, (t) => o.faces.matchOf(t), o.faces.threshold, o.config);
    if (!people.ids.length) return p;
    const out: NotifyPayload = { ...p, facts: { ...p.facts, people } };
    return o.config.names && p.label === "person" && !p.facts?.kind ? withNames(out, cam, people) : out;
  };
}

// --- family (admins mark people) and who doesn't want alerts for family alone (each person, default off) -----------

interface FamilyData {
  family: string[]; // face-service person ids
  skip: string[]; // sign-in user ids: "Don't alert me when only family is seen"
}

export class FamilyStore {
  data: FamilyData;
  constructor(private file: string | null) {
    const d = file ? loadJson<Partial<FamilyData>>(file) : undefined;
    this.data = { family: Array.isArray(d?.family) ? d.family.filter((x) => typeof x === "string") : [], skip: Array.isArray(d?.skip) ? d.skip.filter((x) => typeof x === "string") : [] };
  }
  isFamily = (person: string) => this.data.family.includes(person);
  skips = (userId: string) => this.data.skip.includes(userId);
  setFamily(person: string, on: boolean) {
    this.data.family = this.data.family.filter((x) => x !== person).concat(on ? [person] : []);
    this.save();
  }
  setSkip(userId: string, on: boolean) {
    this.data.skip = this.data.skip.filter((x) => x !== userId).concat(on ? [userId] : []);
    this.save();
  }
  private save() {
    if (this.file) saveJson(this.file, this.data);
  }
}

/**
 * push.ts filter: false (not this person) only when they turned the switch on, every person track in the moment was
 * matched with confidence, and every one of those people is family. Anything unknown or partial lets the push through,
 * and alarms never reach filters (sendUrgent); checked here again all the same.
 */
export function familyFilter(store: Pick<FamilyStore, "isFamily" | "skips">) {
  return (userId: string, p: NotifyPayload): boolean => {
    // person pushes only: a car, package or loiter push in a moment where only family was recognised still goes out
    if (HEARD_LABELS.has(p.label) || p.label !== "person" || p.facts?.kind || !store.skips(userId)) return true;
    const people = p.facts?.people;
    if (!people?.all || !people.ids.length) return true;
    return !people.ids.every((id) => store.isFamily(id));
  };
}

const ID = /^[A-Za-z0-9._-]{1,80}$/;

/**
 * /api/familiar: GET { family: person ids, skip: mine, names: the install shows names in alerts }; PUT /me { skip }
 * (anyone, for themself); PUT /people/:id { family } (admins; a named person, not "Not a person").
 */
export function familiarRoutes(o: { store: FamilyStore; isAdmin: (req: Request) => boolean; people: () => Promise<Person[]>; names: boolean }): Router {
  const r = express.Router();
  const me = (req: Request) => (req as Authed).user;
  r.get("/", (req, res) => {
    res.json({ family: o.store.data.family, skip: !!me(req) && o.store.skips(me(req)!.id), names: o.names });
  });
  r.put("/me", (req, res) => {
    const body = z.object({ skip: z.boolean() }).safeParse(req.body);
    const u = me(req);
    if (!body.success) return res.status(400).json({ error: "skip (true or false) required" });
    if (!u) return res.status(400).json({ error: "Only with sign-in on" });
    o.store.setSkip(u.id, body.data.skip);
    res.json({ skip: o.store.skips(u.id) });
  });
  r.put("/people/:id", async (req, res) => {
    if (!o.isAdmin(req)) return res.status(403).json({ error: "Only an admin can mark family" });
    const id = String(req.params.id);
    const body = z.object({ family: z.boolean() }).safeParse(req.body);
    if (!ID.test(id) || !body.success) return res.status(400).json({ error: "family (true or false) required" });
    let list: Person[];
    try {
      list = await o.people();
    } catch (err) {
      if (err instanceof FacesUnavailable) return res.status(503).json({ error: err.message });
      throw err;
    }
    const p = list.find((x) => x.id === id);
    if (!p || p.ignore) return res.status(404).json({ error: "No such person" });
    o.store.setFamily(id, body.data.family);
    res.json({ family: o.store.isFamily(id) });
  });
  return r;
}
