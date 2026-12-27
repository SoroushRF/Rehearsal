import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PAGE_FILE, routeFor } from "../../web/src/route";
import { buildApp, pageFile } from "../src/app";

const built = mkdtempSync(join(tmpdir(), "rehearsal-pages-"));
const indexOnly = mkdtempSync(join(tmpdir(), "rehearsal-pages-old-"));
writeFileSync(join(indexOnly, "index.html"), "index.html");
for (const page of Object.values(PAGE_FILE)) writeFileSync(join(built, page), page);
afterAll(() => {
  for (const dir of [built, indexOnly]) rmSync(dir, { recursive: true });
});

const ADDRESSES = [
  "/",
  "/?",
  "/?utm_source=x",
  "/?bundle=phantom",
  "/?bundle",
  "/?replay=phantom",
  "/?replay=",
  "/?replay",
  "/?%72eplay=phantom",
  "/?replays=1",
  "/?x=replay",
  "/?bundle=a&replay=b",
  "/?view=plans",
  "/?q=%",
  "/app",
  "/app?replay=phantom",
  "/app?bundle=phantom",
  "/app/",
  "/plans/review",
];

describe("which built page answers an address", () => {
  it.each(ADDRESSES)("%s: the file is the one for the page the browser shows", async (address) => {
    const { pathname, search } = new URL(address, "http://localhost");
    const expected = PAGE_FILE[routeFor(pathname, search)];
    expect(pageFile(built, address)).toBe(expected);
    const app = buildApp({ webRoot: built });
    try {
      const page = await app.inject({ url: address, headers: { accept: "text/html" } });
      expect(page.statusCode).toBe(200);
      expect(page.headers["content-type"]).toContain("text/html");
      expect(page.body).toBe(expected);
      const head = await app.inject({
        method: "HEAD",
        url: address,
        headers: { accept: "text/html" },
      });
      expect(head.statusCode).toBe(200);
      expect(head.headers["content-length"]).toBe(String(expected.length));
      expect(head.body).toBe("");
    } finally {
      await app.close();
    }
  });

  it("answers / whatever the client accepts, and every address from a build with only index.html", async () => {
    const app = buildApp({ webRoot: built });
    const old = buildApp({ webRoot: indexOnly });
    try {
      expect((await app.inject({ url: "/", headers: { accept: "*/*" } })).body).toBe(
        "landing.html",
      );
      expect((await app.inject({ url: "/app", headers: { accept: "*/*" } })).statusCode).toBe(404);
      for (const url of ADDRESSES)
        expect((await old.inject({ url, headers: { accept: "text/html" } })).body).toBe(
          "index.html",
        );
    } finally {
      await app.close();
      await old.close();
    }
  });
});
