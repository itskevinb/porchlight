import Anthropic from "@anthropic-ai/sdk";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Router, type Request } from "express";
import { z } from "zod";
import { adminOnly } from "./admin.js";

// Settings for the install itself (Settings → This install, admins): the house's time zone and the Claude API key,
// so a new install needs no config editing. Stored in the app's state dir; the config file and a server-side
// credential (reference install: systemd LoadCredential) still win when set. Changes restart the app (systemd / Docker bring it back).

export interface SiteData {
  timeZone?: string;
  storage?: { maxUsePercent?: number }; // read by the recorder upkeep each minute; 0 = no limit (default 90)
}

/** Recordings disk and what each camera uses (the recorder upkeep writes storage.json every 10 min). */
export interface StorageInfo {
  dir: string;
  where: string | null; // the host folder or share, when the install says (PORCHLIGHT_RECORDINGS_LABEL)
  size: number | null;
  avail: number | null;
  at: number | null;
  maxUsePercent: number;
  cameras: { id: string; name: string; bytes: number | null; oldest: number | null; days: number | null; eventsOnly: boolean }[];
}

/**
 * The zone the apps show times in (`me.timeZone`), or undefined to leave each phone on its own. UTC counts as not set:
 * it is what a container gets when nobody chose (the Docker starter's TZ default), and switching a phone that showed its
 * own local time to UTC would be wrong for nearly every house (PR 85 secondary review). Pick a zone in Settings → This
 * install, or TZ in Docker's .env, to have every phone show house time.
 */
export const appTimeZone = (tz: string | undefined): string | undefined =>
  tz && validTimeZone(tz) && !/^(Etc\/)?(UTC|UCT|GMT|Zulu|Universal|Greenwich)([+-]0)?$/i.test(tz) ? tz : undefined;

export const validTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

export class SiteStore {
  constructor(private dir: string) {}

  private get file() {
    return path.join(this.dir, "site.json");
  }
  private get keyFile() {
    return path.join(this.dir, "secrets", "anthropic_api_key");
  }

  read(): SiteData {
    try {
      return JSON.parse(readFileSync(this.file, "utf8")) as SiteData;
    } catch {
      return {};
    }
  }

  write(d: SiteData) {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(d) + "\n");
    renameSync(`${this.file}.tmp`, this.file);
  }

  /** The key saved from the app (0600), or null. */
  key(): string | null {
    try {
      return readFileSync(this.keyFile, "utf8").trim() || null;
    } catch {
      return null;
    }
  }

  setKey(k: string | null) {
    if (!k) return rmSync(this.keyFile, { force: true });
    mkdirSync(path.dirname(this.keyFile), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.keyFile}.tmp`, k.trim() + "\n", { mode: 0o600 });
    chmodSync(`${this.keyFile}.tmp`, 0o600);
    renameSync(`${this.keyFile}.tmp`, this.keyFile);
  }
}

/** Does Anthropic accept this key? (one cheap call) */
export async function checkClaudeKey(apiKey: string): Promise<string | null> {
  try {
    await new Anthropic({ apiKey, maxRetries: 0, timeout: 15_000 }).models.list({ limit: 1 });
    return null;
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return "Anthropic doesn't accept that key";
    if (e instanceof Anthropic.PermissionDeniedError) return "That key isn't allowed to use the API";
    return `Couldn't check the key: ${e instanceof Error ? e.message : String(e)}`;
  }
}

export interface SiteOptions {
  store: SiteStore;
  isAdmin: (req: Request) => boolean;
  /** What's in effect now. */
  timeZone: string;
  vision?: "sol" | "claude-with-sol" | "claude" | "off";
  claude: "server" | "app" | null; // where the key in use came from (server = credential/env, can't change here)
  check?: (key: string) => Promise<string | null>;
  restart?: () => void;
  storage?: () => StorageInfo;
}

/** Changes on every start, so a page can tell "the restarted app answered" from "the old one hasn't exited yet". */
const BOOT = `${process.pid}-${Date.now()}`;

export function siteRoutes(o: SiteOptions): Router {
  const r = Router();
  const check = o.check ?? checkClaudeKey;
  const restart = o.restart ?? (() => setTimeout(() => process.exit(0), 500));
  r.use(adminOnly(o.isAdmin, "Only an admin can change this"));

  r.get("/", (_req, res) => {
    res.json({ timeZone: o.timeZone, claude: o.claude, vision: o.vision, boot: BOOT, storage: o.storage?.() ?? null });
  });

  r.put("/", async (req, res) => {
    const body = z
      .object({
        timeZone: z.string().max(64).optional(),
        claudeKey: z.string().trim().max(300).nullable().optional(),
        maxUsePercent: z.union([z.literal(0), z.number().int().min(50).max(99)]).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "time zone or Claude key" });
    const b = body.data;
    if (b.timeZone !== undefined && !validTimeZone(b.timeZone)) return res.status(400).json({ error: `Unknown time zone ${b.timeZone}` });
    if (b.claudeKey !== undefined && o.claude === "server") return res.status(409).json({ error: "The Claude key is set on the server, so change it there" });
    if (b.claudeKey) {
      const err = await check(b.claudeKey);
      if (err) return res.status(400).json({ error: err });
    }
    if (b.timeZone !== undefined) o.store.write({ ...o.store.read(), timeZone: b.timeZone });
    if (b.claudeKey !== undefined) o.store.setKey(b.claudeKey);
    if (b.maxUsePercent !== undefined) o.store.write({ ...o.store.read(), storage: { maxUsePercent: b.maxUsePercent } });
    // The space limit is read by the recorder upkeep each minute; only the time zone and the key need the app restarted.
    const restarting = b.timeZone !== undefined || b.claudeKey !== undefined;
    res.json({ ok: true, restarting });
    if (restarting) restart();
  });

  return r;
}
