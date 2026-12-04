import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseSync } from "vite";

// The scanner behind stream-pipes.test.ts. It reads the syntax tree (vite's parser, which vitest already brings),
// not lines of text, so comments, spacing, aliases and bracket access don't hide a hookup (TEST-3):
//   src.pipe(res) / src.pipe (res) / src?.["pipe"](res) / body.pipeTo(w)      member pipe / pipeTo
//   import { pipeline as pl } / stream.pipeline(...) / const { pipeline } = s  any name pipeline
//   Readable.fromWeb(b) / Readable["from"](b) / stream.Readable.from(b)       fromWeb anywhere, from on Readable

export type Hit = { file: string; line: number; code: string; what: string };

type Node = { type: string; start: number; end: number; [k: string]: unknown };

const isNode = (v: unknown): v is Node => !!v && typeof v === "object" && typeof (v as Node).type === "string";

/** The name a member access or object key reads, for plain (a.b), computed string (a["b"], a[`b`]) or key forms. */
function nameOf(n: unknown): string | null {
  if (!isNode(n)) return null;
  if (n.type === "Identifier") return n.name as string;
  if (n.type === "Literal" && typeof n.value === "string") return n.value;
  if (n.type === "TemplateLiteral" && (n.expressions as unknown[]).length === 0) {
    const q = (n.quasis as { value: { cooked: string } }[])[0];
    return q?.value.cooked ?? null;
  }
  return null;
}

function check(n: Node): string | null {
  if (n.type === "MemberExpression") {
    const prop = nameOf(n.property);
    if (prop === "pipe" || prop === "pipeTo") return `.${prop}()`;
    if (prop === "pipeline") return "pipeline()";
    if (prop === "fromWeb") return "Readable.fromWeb()";
    const obj = n.object as Node;
    const objName = obj.type === "MemberExpression" ? nameOf(obj.property) : nameOf(obj);
    if (prop === "from" && objName === "Readable") return "Readable.from()";
  }
  if (n.type === "Identifier" && n.name === "pipeline") return "pipeline()";
  if (n.type === "ImportSpecifier" && nameOf(n.imported) === "pipeline") return "pipeline()";
  if (n.type === "Property" && nameOf(n.key) === "pipeline") return "pipeline()"; // const { pipeline: p } = stream
  return null;
}

/** Every raw stream hookup in one file's source, one per line. */
export function scanSource(file: string, source: string): Hit[] {
  const { program, errors } = parseSync(file, source, { lang: file.endsWith(".tsx") ? "tsx" : "ts" });
  if (errors.length) throw new Error(`${file}: can't parse: ${errors[0].message}`);
  const lines = source.split("\n");
  const lineAt = (offset: number) => source.slice(0, offset).split("\n").length;
  const hits = new Map<number, Hit>();
  const walk = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!isNode(v)) return;
    const what = check(v);
    if (what) {
      const line = lineAt(v.start);
      if (!hits.has(line)) hits.set(line, { file, line, code: lines[line - 1].trim(), what });
    }
    for (const [k, c] of Object.entries(v)) if (k !== "type" && c && typeof c === "object") walk(c);
  };
  walk(program);
  return [...hits.values()].sort((a, b) => a.line - b.line);
}

/** Every .ts file under dir (subfolders too), relative paths. */
export function sources(dir: string, rel = ""): string[] {
  return readdirSync(path.join(dir, rel))
    .sort()
    .flatMap((f) => {
      const r = rel ? `${rel}/${f}` : f;
      return statSync(path.join(dir, r)).isDirectory() ? sources(dir, r) : /\.tsx?$/.test(f) && !f.endsWith(".d.ts") ? [r] : [];
    });
}

export const scanDir = (dir: string): Hit[] => sources(dir).flatMap((f) => scanSource(f, readFileSync(path.join(dir, f), "utf8")));

export type Allowed = { file: string; code: string; why: string; until: string; approved: string };

/**
 * Hits not covered by an exception, and exceptions nothing uses any more. An exception covers one line: the same
 * file and the same code (trimmed). A second identical line needs its own entry.
 */
export function unexcused(hits: Hit[], allowed: Allowed[]): { found: Hit[]; unused: Allowed[] } {
  const left = [...allowed];
  const found = hits.filter((h) => {
    const i = left.findIndex((a) => a.file === h.file && a.code === h.code);
    if (i < 0) return true;
    left.splice(i, 1);
    return false;
  });
  return { found, unused: left };
}
