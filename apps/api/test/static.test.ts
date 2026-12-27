import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";

const root = mkdtempSync(join(tmpdir(), "rehearsal-static-"));
writeFileSync(join(root, "index.html"), "<!doctype html><title>Review</title>");
afterAll(() => rmSync(root, { recursive: true }));

describe.each([root, null])("unknown commands with web root %s", (webRoot) => {
  it.each(["/internal/era/tenant-token", "/internal", "/api/missing", "/api?x=1", "/review"])(
    "refuses POST %s instead of serving the SPA",
    async (url) => {
      const app = buildApp({ webRoot });
      try {
        const res = await app.inject({ method: "POST", url, headers: { accept: "text/html" } });
        expect(res.statusCode).toBe(404);
        expect(res.headers["content-type"]).toContain("application/json");
      } finally {
        await app.close();
      }
    },
  );
});

it("serves HTML navigation while keeping API/internal GETs and JSON clients outside the SPA", async () => {
  const app = buildApp({ webRoot: root });
  try {
    for (const method of ["GET", "HEAD"] as const) {
      const res = await app.inject({
        method,
        url: "/plans/review",
        headers: { accept: "text/html" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("text/html");
    }
    for (const [url, accept] of [
      ["/api", "text/html"],
      ["/internal/missing", "text/html"],
      ["/plans/review", "application/json"],
    ]) {
      expect((await app.inject({ url, headers: { accept } })).statusCode).toBe(404);
    }
  } finally {
    await app.close();
  }
});

describe("caching and precompressed files", () => {
  // "assets" in the folder's own path: only files under the web root's assets/ may be immutable.
  const built = join(root, "assets", "dist");
  const js = `console.log("${"x".repeat(500)}")`;
  const files = {
    "index.html": `<!doctype html><title>Review</title>${" ".repeat(500)}`,
    "assets/index-AbCd1234.js": js,
    "assets/tiny-AbCd1234.js": "1",
    "replays/phantom.json": JSON.stringify({ id: "phantom", pad: "y".repeat(500) }),
  };
  for (const [name, text] of Object.entries(files)) {
    const path = join(built, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
    if (name.includes("tiny")) continue; // The build writes no variant when it would be larger.
    writeFileSync(`${path}.br`, brotliCompressSync(text));
    writeFileSync(`${path}.gz`, gzipSync(text));
  }
  const JS = "/assets/index-AbCd1234.js";
  const YEAR = "public, max-age=31536000, immutable";

  const app = buildApp({ webRoot: built });
  afterAll(() => app.close());
  const get = (url: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET") =>
    app.inject({ method, url, headers });

  it.each([
    ["gzip, deflate, br, zstd", "br"],
    ["gzip", "gzip"],
    ["br;q=0, gzip", "gzip"],
    ["identity", undefined],
    ["", undefined],
    [undefined, undefined],
  ])("answers accept-encoding %s with %s", async (accept, encoding) => {
    const res = await get(JS, accept === undefined ? {} : { "accept-encoding": accept });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-encoding"]).toBe(encoding);
    expect(res.headers["content-type"]).toBe("application/javascript; charset=utf-8");
    expect(res.headers.vary).toBe("accept-encoding");
    const body =
      encoding === "br"
        ? brotliDecompressSync(res.rawPayload)
        : encoding === "gzip"
          ? gunzipSync(res.rawPayload)
          : res.rawPayload;
    expect(body.toString()).toBe(js);
  });

  it("sends the original when the build wrote no smaller variant", async () => {
    const res = await get("/assets/tiny-AbCd1234.js", { "accept-encoding": "br, gzip" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body).toBe("1");
  });

  it("keeps only hashed assets for a year", async () => {
    for (const enc of ["br", "gzip", "identity"]) {
      const headers = { "accept-encoding": enc, accept: "text/html" };
      expect((await get(JS, headers)).headers["cache-control"]).toBe(YEAR);
      // The last three are addresses that fall back to index.html, one of them under assets/.
      for (const url of [
        "/",
        "/index.html",
        "/replays/phantom.json",
        "/app",
        "/assets",
        "/assets/gone-AbCd1234.js",
      ]) {
        const res = await get(url, headers);
        expect(res.statusCode, url).toBe(200);
        expect(res.headers["cache-control"], url).toBe("no-cache");
      }
    }
  });

  it("answers a missing asset with an uncached 404, never the page", async () => {
    for (const enc of ["br", "identity"]) {
      const res = await get("/assets/gone-AbCd1234.js", { "accept-encoding": enc, accept: "*/*" });
      expect(res.statusCode).toBe(404);
      expect(res.headers["content-type"]).toContain("application/json");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["content-encoding"]).toBeUndefined();
    }
  });

  it("answers HEAD like GET, without a body", async () => {
    for (const url of ["/", JS]) {
      const [a, b] = [
        await get(url, { "accept-encoding": "br" }),
        await get(url, { "accept-encoding": "br" }, "HEAD"),
      ];
      expect(b.statusCode).toBe(200);
      expect(b.rawPayload).toHaveLength(0);
      for (const h of [
        "content-type",
        "content-encoding",
        "content-length",
        "cache-control",
        "etag",
      ])
        expect(b.headers[h], h).toBe(a.headers[h]);
    }
  });

  it("revalidates each encoding by its own ETag", async () => {
    for (const url of ["/", JS]) {
      const br = await get(url, { "accept-encoding": "br" });
      const raw = await get(url);
      expect(br.headers.etag).not.toBe(raw.headers.etag);
      const same = { "accept-encoding": "br", "if-none-match": String(br.headers.etag) };
      const hit = await get(url, same);
      expect(hit.statusCode).toBe(304);
      expect(hit.rawPayload).toHaveLength(0);
      expect(hit.headers["cache-control"]).toBe(br.headers["cache-control"]);
      expect((await get(url, { "if-none-match": String(br.headers.etag) })).statusCode).toBe(200);
    }
  });

  it("serves byte ranges of the file as it was encoded", async () => {
    const raw = await get(JS, { range: "bytes=0-10" });
    expect(raw.statusCode).toBe(206);
    expect(raw.body).toBe(js.slice(0, 11));
    expect(raw.headers["content-range"]).toBe(`bytes 0-10/${js.length}`);
    const br = await get(JS, { range: "bytes=0-10", "accept-encoding": "br" });
    expect(br.statusCode).toBe(206);
    expect(br.headers["content-encoding"]).toBe("br");
    expect(br.rawPayload).toEqual(brotliCompressSync(js).subarray(0, 11));
    expect((await get(JS, { range: "bytes=99999-" })).statusCode).toBe(416);
  });

  it("leaves /api answers alone", async () => {
    const health = await get("/api/health", { "accept-encoding": "br" });
    const missing = await get("/api/assets/x.js", { "accept-encoding": "br" });
    expect(health.statusCode).toBe(200);
    expect(missing.statusCode).toBe(404);
    for (const res of [health, missing]) {
      expect(res.headers["cache-control"]).toBeUndefined();
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(res.headers.vary).toBeUndefined();
    }
  });
});
