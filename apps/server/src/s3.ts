import { createHash, createHmac } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";

// The two S3 calls off-site copies need (offsite.ts): PUT a file and DELETE it by name (a B2 hide; both need only the
// key's writeFiles), signed with AWS Signature V4. Works with any S3 API
// (Backblaze B2, MinIO, AWS). Hand-rolled like metrics.ts: one call doesn't need the AWS SDK. The file is streamed
// twice (hash, then upload), never held in memory: the app runs under a 256 MB cap.

export interface S3Target {
  endpoint: string; // https://s3.us-west-004.backblazeb2.com
  region: string; // us-west-004
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

const hmac = (key: Buffer | string, s: string) => createHmac("sha256", key).update(s).digest();
const hex = (s: string) => createHash("sha256").update(s).digest("hex");

/** S3's URI encoding: everything but unreserved characters, and "/" kept in object keys. */
export function uriEncode(s: string, keepSlash = true): string {
  return [...Buffer.from(s, "utf8")]
    .map((b) => {
      const c = String.fromCharCode(b);
      if (/[A-Za-z0-9\-._~]/.test(c) || (keepSlash && c === "/")) return c;
      return `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

/**
 * The Authorization header for one request (SigV4, service s3, no query string). `headers` must already hold host,
 * x-amz-date and x-amz-content-sha256; every header given is signed.
 */
export function sign(o: { method: string; path: string; headers: Record<string, string>; region: string; accessKeyId: string; secretAccessKey: string }): string {
  const amzDate = o.headers["x-amz-date"];
  const day = amzDate.slice(0, 8);
  const names = Object.keys(o.headers).map((k) => k.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(o.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const canonical = [
    o.method,
    o.path,
    "",
    ...names.map((n) => `${n}:${String(lower[n]).trim().replace(/\s+/g, " ")}`),
    "",
    names.join(";"),
    lower["x-amz-content-sha256"],
  ].join("\n");
  const scope = `${day}/${o.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, hex(canonical)].join("\n");
  const kDate = hmac(`AWS4${o.secretAccessKey}`, day);
  const kSigning = hmac(hmac(hmac(kDate, o.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");
  return `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope},SignedHeaders=${names.join(";")},Signature=${signature}`;
}

function fileSha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file)
      .on("data", (c) => h.update(c))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });
}

/** x-amz-date: 20261018T201500Z */
export const amzDate = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** S3 DeleteObject by key (no version): on B2 this hides the file (it needs only writeFiles), and the bucket's
 * lifecycle rule purges hidden files later. Resolves when S3 accepted it. */
export async function hideObject(t: S3Target, key: string, o: { timeoutMs?: number; now?: () => Date } = {}): Promise<void> {
  const url = new URL(t.endpoint);
  const path = `${url.pathname.replace(/\/$/, "")}/${uriEncode(t.bucket)}/${uriEncode(key)}`;
  const headers: Record<string, string> = { host: url.host, "x-amz-content-sha256": EMPTY_SHA, "x-amz-date": amzDate((o.now ?? (() => new Date()))()) };
  headers.authorization = sign({ method: "DELETE", path, headers, region: t.region, accessKeyId: t.accessKeyId, secretAccessKey: t.secretAccessKey });
  await send(url, "DELETE", path, headers, null, o.timeoutMs ?? 30_000);
}

const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** One request. Settles exactly once: when the response ends, on any error of the request or the response (a
 * connection dropped after the headers shows only as aborted/close on the response, FEAT-2), or at a deadline of
 * timeoutMs for the whole exchange (the socket timeout alone restarts on every byte). */
function send(url: URL, method: string, path: string, headers: Record<string, string>, file: string | null, timeoutMs: number): Promise<string> {
  const lib = url.protocol === "http:" ? http : https;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err: Error | null, etag = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (!err) return resolve(etag);
      req.destroy();
      reject(err);
    };
    const deadline = setTimeout(() => done(new Error(`${method} took over ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    deadline.unref?.();
    const req = lib.request({ method, hostname: url.hostname, port: url.port || undefined, path, headers, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.length < 64 && chunks.push(c));
      res.on("error", (e) => done(e));
      res.on("aborted", () => done(new Error(`${method} response cut off`)));
      res.on("close", () => {
        if (!res.complete) done(new Error(`${method} response cut off`));
      });
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) return done(null, String(res.headers.etag ?? "").replace(/"/g, ""));
        const body = Buffer.concat(chunks).toString("utf8");
        const code = /<Code>([^<]+)<\/Code>/.exec(body)?.[1];
        const msg = /<Message>([^<]+)<\/Message>/.exec(body)?.[1];
        done(new Error(`S3 ${res.statusCode}${code ? ` ${code}` : ""}${msg ? `: ${msg}` : ""}`));
      });
    });
    req.on("timeout", () => req.destroy(new Error(`${method} timed out`)));
    req.on("error", (e) => done(e));
    if (file) createReadStream(file).on("error", (e) => req.destroy(e)).pipe(req);
    else req.end();
  });
}

/** PUT a local file as `key`. Resolves with the ETag; throws with S3's own error code when it refuses. */
export async function putFile(t: S3Target, key: string, file: string, o: { contentType: string; meta?: Record<string, string>; timeoutMs?: number; now?: () => Date }): Promise<string> {
  const size = statSync(file).size;
  const sha = await fileSha256(file);
  const url = new URL(t.endpoint);
  const basePath = url.pathname.replace(/\/$/, "");
  const path = `${basePath}/${uriEncode(t.bucket)}/${uriEncode(key)}`;
  const headers: Record<string, string> = {
    host: url.host,
    "content-length": String(size),
    "content-type": o.contentType,
    "x-amz-content-sha256": sha,
    "x-amz-date": amzDate((o.now ?? (() => new Date()))()),
  };
  // Metadata must be plain ASCII in a header
  for (const [k, v] of Object.entries(o.meta ?? {})) headers[`x-amz-meta-${k.toLowerCase()}`] = v.replace(/[^\x20-\x7e]/g, "?").slice(0, 300);
  headers.authorization = sign({ method: "PUT", path, headers, region: t.region, accessKeyId: t.accessKeyId, secretAccessKey: t.secretAccessKey });

  return send(url, "PUT", path, headers, file, o.timeoutMs ?? 120_000);
}

export interface B2Key {
  endpoint: string;
  region: string | null; // from a B2 endpoint (s3.<region>.backblazeb2.com); null for any other address
  bucket: string | null; // the one bucket the key is restricted to
  namePrefix: string | null;
  capabilities: string[];
}

export const B2_AUTHORIZE_URL = "https://api.backblazeb2.com/b2api/v3/b2_authorize_account";

/** What a B2 application key may do and where its bucket's S3 API is (b2_authorize_account: any key may call it, no
 * capability needed). `url` is for tests (a fake B2). */
export async function b2Authorize(keyId: string, key: string, fetchFn: typeof fetch = fetch, url = B2_AUTHORIZE_URL): Promise<B2Key> {
  const r = await fetchFn(url, {
    headers: { authorization: `Basic ${Buffer.from(`${keyId}:${key}`).toString("base64")}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`B2 authorize answered ${r.status}`);
  const j = (await r.json()) as { apiInfo?: { storageApi?: { s3ApiUrl?: string; allowed?: { buckets?: { name?: string | null }[] | null; namePrefix?: string | null; capabilities?: string[] } } } };
  const api = j.apiInfo?.storageApi;
  const endpoint = api?.s3ApiUrl;
  if (!endpoint) throw new Error("B2 authorize gave no S3 endpoint");
  const region = /^https:\/\/s3\.([a-z0-9-]+)\.backblazeb2\.com/.exec(endpoint)?.[1] ?? null;
  const buckets = api?.allowed?.buckets ?? [];
  return {
    endpoint,
    region,
    bucket: buckets.length === 1 ? buckets[0].name ?? null : null,
    namePrefix: api?.allowed?.namePrefix ?? null,
    capabilities: api?.allowed?.capabilities ?? [],
  };
}
