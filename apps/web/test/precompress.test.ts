import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterAll, expect, it } from "vitest";
import { compressDir } from "../precompress";

const dir = mkdtempSync(join(tmpdir(), "rehearsal-precompress-"));
afterAll(() => rmSync(dir, { recursive: true }));

it("writes variants that decompress to the original, and none that would be larger", async () => {
  const text = "é → plan ".repeat(200);
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), text);
  writeFileSync(join(dir, "assets/a.js"), text);
  writeFileSync(join(dir, "assets/tiny.js"), "1");
  writeFileSync(join(dir, "assets/empty.css"), "");
  writeFileSync(join(dir, "assets/font.woff2"), text);
  await compressDir(dir);
  expect(readdirSync(dir).sort()).toEqual([
    "assets",
    "index.html",
    "index.html.br",
    "index.html.gz",
  ]);
  expect(readdirSync(join(dir, "assets")).sort()).toEqual([
    "a.js",
    "a.js.br",
    "a.js.gz",
    "empty.css",
    "font.woff2",
    "tiny.js",
  ]);
  expect(brotliDecompressSync(readFileSync(join(dir, "assets/a.js.br"))).toString()).toBe(text);
  expect(gunzipSync(readFileSync(join(dir, "assets/a.js.gz"))).toString()).toBe(text);
});

it("has no unhashed file under assets/, which the API tells browsers to keep for a year", () => {
  const publicDir = fileURLToPath(new URL("../public", import.meta.url));
  expect(readdirSync(publicDir)).not.toContain("assets");
});
