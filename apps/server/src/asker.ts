import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod/v4";
import type { Moment } from "./moments.js";

// Ask: a plain-words question about what the cameras saw. Claude gets a text log of recent moments (time, camera,
// what was detected, the verifier's verdict and description), never an image, so indoor frames stay in the house.
// It answers in a sentence or three and cites moments by their line number; the app shows those as cards.
// For questions about how something looked, it can call `find_by_look`: CLIP visual search over every detection
// close-up, run in the house (services/search). The result is more log lines with a similarity score, still text.
// For who/what/how-often questions beyond the week (or by a named person), `find_in_history` queries the history
// database (history.ts): counts and log lines going back up to a year. Names recognised by face are in the lines.

export const AskResult = z.object({
  answer: z.string(),
  moments: z.array(z.number().int()),
});
export type AskResult = z.infer<typeof AskResult>;

/** A tool Claude may call while answering; `run` returns the text it reads back. */
export interface AskTool {
  name: string;
  description: string;
  input_schema: Anthropic.Tool.InputSchema;
  run(input: unknown): Promise<string>;
}

export interface Asker {
  model: string;
  ask(system: string, user: string, tools?: AskTool[]): Promise<AskResult>;
}

/** History for Ask: matching moments newest first (at most `limit`) and how many match in all. */
export type HistoryFn = (q: { person?: string; label?: string; cameras: string[]; after: number; limit: number }) => { moments: Moment[]; total: number; people: string[] };

/** Visual search for Ask: moments whose close-ups look most like `query`, best first, with CLIP similarity. */
export type LookFn = (query: string, cameras: string[]) => Promise<{ moment: Moment; score: number }[]>;

export interface AskCamera {
  id: string;
  name: string;
  indoor: boolean;
  deliveries?: boolean;
  describe: boolean;
  note?: string;
}

const STATUS: Record<string, string> = {
  verified: "Claude: real",
  unsure: "Claude: unsure",
  hushed: "Claude: probably NOT real",
};

/** "Thu Oct 15 14:31" in the house's time zone. */
export function stamp(t: number, timeZone: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    })
      .formatToParts(new Date(t * 1000))
      .map((x) => [x.type, x.value]),
  );
  return `${p.weekday} ${p.month} ${p.day} ${p.hour}:${p.minute}`;
}

function length(m: Moment): string {
  if (m.end === null) return "still happening";
  const s = Math.max(1, Math.round(m.end - m.start));
  return s < 90 ? `${s}s` : `${Math.round(s / 60)} min`;
}

/** One log line per moment. `n` is what Claude cites. */
export function momentLine(n: number, m: Moment, timeZone: string): string {
  const parts = [`#${n}`, stamp(m.start, timeZone), length(m), m.cameraName, m.objects.join(", ") || "motion"];
  if (m.who?.length) parts.push(`recognised: ${m.who.join(", ")}`);
  if (m.zones.length) parts.push(`zone ${m.zones.join(", ")}`);
  if (m.severity === "alert") parts.push("alert");
  if (m.delivery?.left || m.delivery?.taken) {
    parts.push(`delivery check: package ${m.delivery.left ? "LEFT" : "TAKEN"}: "${m.delivery.description}"`);
  }
  if (m.verdict) {
    const actual = m.verdict.status === "hushed" && m.verdict.actual ? ` (looked like ${m.verdict.actual.replace(/_/g, " ")})` : "";
    parts.push(`${STATUS[m.verdict.status]}${actual}${m.verdict.description ? `: "${m.verdict.description}"` : ""}`);
  }
  return parts.join(" | ");
}

export function systemPrompt(cameras: AskCamera[], timeZone: string, now: number, since: number, count: number, look = false, clock12 = false, people: string[] | null = null): string {
  const cams = cameras.map(
    (c) => `- ${c.name}${c.note ? ` (${c.note})` : ""}: ${c.indoor ? "indoor" : "outdoor"}; ${c.describe ? "each moment checked and described by Claude from a snapshot" : "detector labels only, no description"}`,
  );
  return [
    "You answer questions about a home's security cameras, for the owner on their phone.",
    `Right now it is ${stamp(now, timeZone)} (local time). The log covers ${stamp(since, timeZone)} to now: ${count} moments, newest first.`,
    "Each line is: #number | start time | how long | camera | what the detector saw | who was recognised | zone | alert | Claude's check and description.",
    "Cameras:",
    ...cams,
    "",
    "How to read the log:",
    "- The log is all you know. Never invent events. If it can't answer the question, say so plainly and say what it does show.",
    "- Detector labels are sometimes wrong. Where Claude checked a moment, trust its check and description over the label.",
    "  Moments marked 'probably NOT real' are almost always false alarms (shadows, decorations): leave them out unless the",
    "  question is about false alarms, but Claude also misses about 1 in 12 real people, so don't call a camera quiet only",
    "  because its moments were hushed. A hushed moment's description still says what was really there (a dog the",
    "  detector called a person is a dog).",
    "- 'animal' means some animal other than a dog or cat.",
    ...(cameras.some((c) => c.deliveries)
      ? [
          `- Packages: on ${cameras.filter((c) => c.deliveries).map((c) => c.name).join(", ")} every real visit gets a delivery check`,
          "  (before/after frames); 'delivery check: package LEFT' is a delivery. Elsewhere only the descriptions say.",
        ]
      : ["- Packages: only the descriptions say."]),
    "- A moment is a stretch of activity, not a count of people: several moments in a row can be one visit.",
    "",
    "How to answer:",
    `- One to three short sentences, conversational, with local times like '${clock12 ? "2:31 pm" : "14:31"}' and days like 'yesterday' or 'Tuesday'.`,
    `  The owner reads a ${clock12 ? "12-hour clock: always write times with am/pm" : "24-hour clock: always write times as 24-hour HH:MM, never am/pm"}.`,
    `- Lead with the direct answer. Group repeats ('the dogs were out back 6 times, last at ${clock12 ? "4:10 pm" : "16:10"}').`,
    "- Never write line numbers or '#' references in the answer; the app shows the cited moments under it.",
    "- In `moments`, list the line numbers that back the answer, most relevant first, at most 8. Empty if none apply.",
    ...(look
      ? [
          "",
          "Looking things up by appearance:",
          "- For questions about how something looked (a colour, a kind of vehicle, clothing, someone carrying something),",
          "  call find_by_look with a short visual description in English, like 'white pickup truck' or 'person in a red",
          "  jacket'. It compares that text with every detection close-up of the last week, inside the house, and returns",
          "  log lines (some may be new numbers you can cite) with a similarity score.",
          "- It always returns the nearest matches, even when nothing fits. Around 0.27 or more is usually a real match;",
          "  under about 0.23 is weak. Cross-check with the descriptions where there are any, and say plainly when the",
          "  matches are weak or uncertain. Indoor cameras have no descriptions, so there the score is all you have.",
          "- Questions about what happened, when, or how often don't need it: the log already answers those.",
        ]
      : []),
    ...(people
      ? [
          "",
          "Who and history:",
          `- Faces are recognised on some cameras; people named so far: ${people.length ? people.join(", ") : "nobody yet"}. 'recognised: Sam'`,
          "  means their face matched. A person moment without a name is someone not recognised (a stranger, or a family",
          "  member whose face wasn't clear), so never say someone wasn't there only because no line names them.",
          "- find_in_history looks up moments by person, thing and camera over any period up to a year, with an exact count.",
          "  Use it for 'how many times', 'when did X last', named people, or anything older than the log above. Lines it",
          "  returns can be cited by their new numbers. Video older than a few days is gone, but the record stays.",
        ]
      : []),
  ].join("\n");
}

const MAX_TOOL_ROUNDS = 3;

export function claudeAsker(apiKey: string, model = "claude-haiku-5-5"): Asker {
  const client = new Anthropic({ apiKey, maxRetries: 2, timeout: 90_000 });
  return {
    model,
    async ask(system, user, tools = []) {
      const defs: Anthropic.Tool[] = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, strict: true }));
      const messages: Anthropic.MessageParam[] = [{ role: "user", content: user }];
      for (let round = 0; ; round++) {
        const response = await client.messages.parse({
          model,
          max_tokens: 4096,
          system,
          output_config: { effort: "medium", format: zodOutputFormat(AskResult) },
          // past the lookup rounds the last request may not call a tool, so one question can't loop on Claude (FEAT-13)
          ...(defs.length ? { tools: defs, ...(round > MAX_TOOL_ROUNDS ? { tool_choice: { type: "none" as const } } : {}) } : {}),
          messages,
        });
        if (response.stop_reason === "refusal") throw new Error("Claude declined to answer that");
        if (response.stop_reason === "tool_use" && round > MAX_TOOL_ROUNDS) throw new Error("Claude kept asking for lookups");
        if (response.stop_reason !== "tool_use") {
          if (!response.parsed_output) throw new Error(`no parsed output (stop_reason ${response.stop_reason})`);
          return response.parsed_output;
        }
        // Tool calls: keep the assistant turn as sent (thinking blocks included), answer every call in one message.
        messages.push({ role: "assistant", content: response.content });
        const calls = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
        const results = await Promise.all(
          calls.map(async (c): Promise<Anthropic.ToolResultBlockParam> => {
            const tool = tools.find((t) => t.name === c.name);
            if (!tool || round >= MAX_TOOL_ROUNDS) {
              return { type: "tool_result", tool_use_id: c.id, is_error: true, content: tool ? "No more lookups: answer from what you have." : `No tool called ${c.name}.` };
            }
            try {
              return { type: "tool_result", tool_use_id: c.id, content: await tool.run(c.input) };
            } catch (err) {
              return { type: "tool_result", tool_use_id: c.id, is_error: true, content: err instanceof Error ? err.message : String(err) };
            }
          }),
        );
        messages.push({ role: "user", content: results });
      }
    },
  };
}

export interface AskOptions {
  asker: Asker;
  cameras: AskCamera[];
  /** Moments since `after` on these cameras, any order (at most maxLines, the newest: the limit applies after the camera
   * filter, so a busy camera the person can't see doesn't push theirs out, FEAT-5). */
  moments: (after: number, cameras: Set<string>) => Promise<Moment[]>;
  days: number;
  maxLines: number;
  maxPerHour: number;
  timeZone: string;
  now?: () => number;
  /** Visual search; without it Ask has the text log only. */
  look?: LookFn;
  /** The history database; without it Ask has the week's log only. */
  history?: HistoryFn;
}

export class AskBusy extends Error {}

export function createAsk(o: AskOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const calls: number[] = [];

  /** `cameraIds`: what the asker may see (a signed-in person's cameras); the log, the lookups and the prompt stay inside it. */
  return async function ask(question: string, cameraIds?: string[], clock12 = false): Promise<{ answer: string; moments: Moment[]; considered: number; since: number }> {
    const allowed = new Set(cameraIds ?? o.cameras.map((c) => c.id));
    const cameras = o.cameras.filter((c) => allowed.has(c.id));
    const t = now();
    while (calls.length && calls[0] < t - 3600) calls.shift();
    if (calls.length >= o.maxPerHour) throw new AskBusy(`limit of ${o.maxPerHour} questions an hour reached`);
    calls.push(t);

    const since = t - o.days * 86400;
    const all = (await o.moments(since, allowed)).filter((m) => allowed.has(m.cameraId)).sort((a, b) => b.start - a.start).slice(0, o.maxLines);
    const oldest = all.length === o.maxLines ? all[all.length - 1].start : since;
    const lines = all.map((m, i) => momentLine(i + 1, m, o.timeZone));
    const user = [`Moment log:`, ...(lines.length ? lines : ["(no moments)"]), "", `Question: ${question}`].join("\n");
    // Lines Claude can cite: the log, plus any moment a lookup turns up that the log didn't list (numbered after it).
    const numbered = [...all];
    const numberOf = new Map(all.map((m, i) => [m.id, i + 1]));
    const tools = o.look && cameras.length ? [lookTool(o.look, cameras, o.timeZone, numbered, numberOf)] : [];
    const people = o.history && cameras.length ? o.history({ cameras: cameras.map((c) => c.id), after: t - 400 * 86400, limit: 1 }).people : null;
    if (o.history && cameras.length) tools.push(historyTool(o.history, cameras, o.timeZone, t, numbered, numberOf));
    const res = await o.asker.ask(systemPrompt(cameras, o.timeZone, t, oldest, all.length, !!o.look && cameras.length > 0, clock12, people), user, tools);
    const cited = [...new Set(res.moments)].filter((n) => n >= 1 && n <= numbered.length).slice(0, 8).map((n) => numbered[n - 1]);
    return { answer: res.answer.trim(), moments: cited, considered: all.length, since: oldest };
  };
}

const HistoryInput = z.object({
  person: z.string().max(40),
  thing: z.string().max(30),
  camera: z.string(),
  days: z.number().int().min(1).max(400),
});

function historyTool(history: HistoryFn, cameras: AskCamera[], timeZone: string, now: number, numbered: Moment[], numberOf: Map<string, number>): AskTool {
  return {
    name: "find_in_history",
    description:
      "Look up moments in the history database (up to a year back): by a recognised person's name (or 'anyone named'), " +
      "by what was seen (person, dog, cat, car, package, animal), by camera, over the last N days. Returns the exact " +
      "number that match and up to 20 log lines, newest first. Empty strings mean 'any'.",
    input_schema: {
      type: "object",
      properties: {
        person: { type: "string", description: "A recognised person's name, 'anyone named', or '' for any" },
        thing: { type: "string", description: "person, dog, cat, car, package, animal, or '' for any" },
        camera: { type: "string", enum: ["all", ...cameras.map((c) => c.id)], description: "A camera id, or all" },
        days: { type: "integer", description: "How far back, 1 to 400 days" },
      },
      required: ["person", "thing", "camera", "days"],
      additionalProperties: false,
    },
    async run(input) {
      const q = HistoryInput.parse(input);
      if (q.camera !== "all" && !cameras.some((c) => c.id === q.camera)) return `No camera called ${q.camera}.`;
      const person = q.person.trim().toLowerCase() === "anyone named" ? "*" : q.person.trim() || undefined;
      const { moments, total } = history({
        person,
        label: q.thing.trim().toLowerCase() || undefined,
        cameras: q.camera === "all" ? cameras.map((c) => c.id) : [q.camera],
        after: now - q.days * 86400,
        limit: 20,
      });
      if (!total) return `No matching moments in the last ${q.days} days.`;
      const lines = moments.map((m) => {
        let n = numberOf.get(m.id);
        if (n === undefined) {
          numbered.push(m);
          n = numbered.length;
          numberOf.set(m.id, n);
        }
        return momentLine(n, m, timeZone);
      });
      return [`${total} matching moments in the last ${q.days} days${total > moments.length ? ` (newest ${moments.length} below)` : ""}:`, ...lines].join("\n");
    },
  };
}

const LookInput = z.object({ query: z.string().min(2).max(120), camera: z.string() });

function lookTool(look: LookFn, cameras: AskCamera[], timeZone: string, numbered: Moment[], numberOf: Map<string, number>): AskTool {
  return {
    name: "find_by_look",
    description:
      "Find moments by how things looked: ranks every detection close-up from the last week against a short English " +
      "description (e.g. 'white pickup truck', 'man carrying a cardboard box'). Returns up to 10 log lines, best first, " +
      "each with a similarity score. camera: one camera's id, or 'all'.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What it looked like, a few words" },
        camera: { type: "string", enum: ["all", ...cameras.map((c) => c.id)], description: "A camera id, or all" },
      },
      required: ["query", "camera"],
      additionalProperties: false,
    },
    async run(input) {
      const q = LookInput.parse(input);
      if (q.camera !== "all" && !cameras.some((c) => c.id === q.camera)) return `No camera called ${q.camera}.`;
      const hits = (await look(q.query, q.camera === "all" ? cameras.map((c) => c.id) : [q.camera])).slice(0, 10);
      if (!hits.length) return "No close-ups in the last week.";
      return hits
        .map(({ moment, score }) => {
          let n = numberOf.get(moment.id);
          if (n === undefined) {
            numbered.push(moment);
            n = numbered.length;
            numberOf.set(moment.id, n);
          }
          return `${momentLine(n, moment, timeZone)} | similarity ${score.toFixed(2)}`;
        })
        .join("\n");
    },
  };
}
