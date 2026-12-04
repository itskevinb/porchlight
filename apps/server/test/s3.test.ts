import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listenLocal } from "./listen.js";
import { amzDate, b2Authorize, hideObject, putFile, sign, uriEncode } from "../src/s3.js";

const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

describe("SigV4", () => {
  // AWS's worked example (S3 docs, "Signature Calculations for the Authorization Header", GET Object)
  it("matches the AWS documentation's GET Object example", () => {
    const auth = sign({
      method: "GET",
      path: "/test.txt",
      headers: { host: "examplebucket.s3.amazonaws.com", range: "bytes=0-9", "x-amz-content-sha256": EMPTY, "x-amz-date": "20130524T000000Z" },
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    });
    expect(auth).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  it("encodes keys the S3 way", () => {
    expect(uriEncode("porchlight/a b/c+d~e.mp4")).toBe("porchlight/a%20b/c%2Bd~e.mp4");
    expect(uriEncode("a/b", false)).toBe("a%2Fb");
    expect(amzDate(new Date("2026-10-18T20:15:00.123Z"))).toBe("20261018T201500Z");
  });
});

describe("putFile", () => {
  async function server(status: number, body = "") {
    const got: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: Buffer }[] = [];
    const s = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        got.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(status, { etag: '"abc"' }).end(body);
      });
    });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return { got, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, close: () => s.close() };
  }
  const file = () => {
    const f = path.join(mkdtempSync(path.join(os.tmpdir(), "porchlight-s3-")), "clip.mp4");
    writeFileSync(f, "video bytes");
    return f;
  };

  it("streams the file with its hash, length, metadata and a signature", async () => {
    const s = await server(200);
    const t = { endpoint: s.url, region: "us-west-004", bucket: "bkt", accessKeyId: "id", secretAccessKey: "sk" };
    const etag = await putFile(t, "porchlight/back_yard/x y.mp4", file(), { contentType: "video/mp4", meta: { moment: "m1", title: "Person – yard" }, now: () => new Date("2026-10-18T20:15:00Z") });
    s.close();
    expect(etag).toBe("abc");
    const r = s.got[0];
    expect(r.method).toBe("PUT");
    expect(r.url).toBe("/bkt/porchlight/back_yard/x%20y.mp4");
    expect(r.body.toString()).toBe("video bytes");
    expect(r.headers["content-length"]).toBe("11");
    expect(r.headers["x-amz-content-sha256"]).toBe(createHash("sha256").update("video bytes").digest("hex"));
    expect(r.headers["x-amz-meta-title"]).toBe("Person ? yard");
    expect(r.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=id\/20261018\/us-west-004\/s3\/aws4_request,SignedHeaders=content-length;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-meta-moment;x-amz-meta-title,Signature=[0-9a-f]{64}$/);
  });

  it("throws with S3's error code", async () => {
    const s = await server(403, "<Error><Code>AccessDenied</Code><Message>not entitled</Message></Error>");
    const t = { endpoint: s.url, region: "r", bucket: "bkt", accessKeyId: "id", secretAccessKey: "sk" };
    await expect(putFile(t, "k.mp4", file(), { contentType: "video/mp4" })).rejects.toThrow("S3 403 AccessDenied: not entitled");
    s.close();
  });

  // FEAT-2: a connection dropped after the headers left the promise pending forever, and off-site copies stopped
  it("rejects when the connection drops after the response headers", async () => {
    const s = await listenLocal(
      http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-length": "100" });
          res.write("partial");
          setTimeout(() => res.socket?.destroy(), 20);
        });
      }),
    );
    const t = { endpoint: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, region: "r", bucket: "bkt", accessKeyId: "id", secretAccessKey: "sk" };
    const settled = Promise.race([putFile(t, "k.mp4", file(), { contentType: "video/mp4" }).then(() => "resolved", (e: Error) => e.message), new Promise((r) => setTimeout(() => r("pending"), 2000))]);
    expect(await settled).toMatch(/cut off/);
    s.close();
  });

  it("gives up at the overall deadline even while bytes still trickle in", async () => {
    const s = await listenLocal(
      http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-length": "1000" });
          const tick = setInterval(() => res.write("x"), 50);
          res.on("close", () => clearInterval(tick));
        });
      }),
    );
    const t = { endpoint: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, region: "r", bucket: "bkt", accessKeyId: "id", secretAccessKey: "sk" };
    await expect(hideObject(t, "k.mp4", { timeoutMs: 300 })).rejects.toThrow(/took over/);
    s.closeAllConnections();
    s.close();
  });

  it("hides an object with a signed DELETE", async () => {
    const s = await server(204);
    await hideObject({ endpoint: s.url, region: "r", bucket: "bkt", accessKeyId: "id", secretAccessKey: "sk" }, "porchlight/a.mp4");
    s.close();
    expect(s.got[0]).toMatchObject({ method: "DELETE", url: "/bkt/porchlight/a.mp4" });
    expect(s.got[0].headers["x-amz-content-sha256"]).toBe(EMPTY);
    expect(s.got[0].headers.authorization).toContain("SignedHeaders=host;x-amz-content-sha256;x-amz-date,");
  });
});

describe("b2Authorize", () => {
  it("reads the endpoint, bucket, prefix and capabilities from the key", async () => {
    let auth = "";
    const fake = (async (_u: string, init: RequestInit) => {
      auth = String((init.headers as Record<string, string>).authorization);
      return Response.json({
        apiInfo: { storageApi: { s3ApiUrl: "https://s3.us-west-004.backblazeb2.com", allowed: { buckets: [{ id: "b", name: "example-bucket" }], namePrefix: "porchlight/", capabilities: ["listBuckets", "writeFiles"] } } },
      });
    }) as typeof fetch;
    expect(await b2Authorize("kid", "sec", fake)).toEqual({ endpoint: "https://s3.us-west-004.backblazeb2.com", region: "us-west-004", bucket: "example-bucket", namePrefix: "porchlight/", capabilities: ["listBuckets", "writeFiles"] });
    expect(auth).toBe(`Basic ${Buffer.from("kid:sec").toString("base64")}`);
  });

  it("throws when B2 refuses the key", async () => {
    await expect(b2Authorize("k", "s", (async () => new Response("", { status: 401 })) as typeof fetch)).rejects.toThrow("B2 authorize answered 401");
  });
});
