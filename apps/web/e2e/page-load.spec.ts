import { expect, type Page, test } from "@playwright/test";

/** The page chunks (`src/pages/`) the browser asked for. */
function pageChunks(page: Page) {
  const seen = new Set<string>();
  page.on("request", (r) => {
    const name = /\/assets\/(landing|replay|app)-[^/]+\.js$/.exec(r.url())?.[1];
    if (name) seen.add(name);
  });
  return seen;
}

test("each page loads only its own code", async ({ page }) => {
  await page.route("**/api/**", (r) => r.abort());
  const chunks = pageChunks(page);
  await page.goto("/?replay=phantom");
  await page.getByTestId("replay-banner").waitFor();
  expect([...chunks]).toEqual(["replay"]);
  chunks.clear();
  for (const address of ["/app", "/?bundle=phantom"]) {
    await page.goto(address);
    await page.getByTestId("plan-hash").waitFor();
    expect([...chunks]).toEqual(["app"]);
  }
});

test("the HTML names the page's code, so it loads beside the entry script", async ({ request }) => {
  for (const [address, chunk] of [
    ["/?replay=phantom", "replay"],
    ["/app", "app"],
  ]) {
    const res = await request.get(address ?? "", { headers: { accept: "text/html" } });
    expect(await res.text()).toMatch(
      new RegExp(`<link rel="modulepreload" crossorigin href="/assets/${chunk}-`),
    );
  }
});

test("the landing page fetches the next pages' code after it has loaded, and runs none", async ({
  page,
}) => {
  const chunks = pageChunks(page);
  const beforeFonts: string[] = [];
  let fonts = 0;
  await page.route("**/*.woff2", async (r) => {
    await new Promise((done) => setTimeout(done, 500));
    fonts++;
    beforeFonts.push(...chunks);
    await r.continue();
  });
  await page.goto("/");
  await expect.poll(() => [...chunks].sort()).toEqual(["app", "replay"]);
  expect(fonts).toBeGreaterThan(0);
  expect(beforeFonts).toEqual([]);
  expect(await page.locator('script[src], link[rel="modulepreload"]').count()).toBe(0);
});

test("the landing page is whole without JavaScript, and its keyboard path works", async ({
  browser,
}) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto("/");
  await expect(page).toHaveTitle("Rehearsal: change control for AI agents");
  await expect(page.locator('meta[name="description"]')).toHaveAttribute("content", /dry|change/);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(page.locator(".plan-readout")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Watch a recorded run" })).toBeFocused();
  await context.close();
});

test("a page chunk that is gone after a deploy is recovered by one reload", async ({ page }) => {
  let navigations = 0;
  page.on("request", (r) => r.isNavigationRequest() && navigations++);
  // The first HTML names a chunk the server no longer has; the reloaded HTML names one it does.
  await page.route(/\/assets\/replay-/, (r) =>
    navigations < 2 ? r.fulfill({ status: 404, json: { error: "not_found" } }) : r.continue(),
  );
  await page.goto("/?replay=phantom");
  await page.getByTestId("replay-banner").waitFor();
  expect(navigations).toBe(2);
  // The next lost chunk gets its own reload.
  expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
});

test("a page chunk that never loads ends in a message, not a reload loop", async ({ page }) => {
  let loads = 0;
  page.on("domcontentloaded", () => loads++);
  await page.route(/\/assets\/replay-/, (r) => r.abort());
  await page.goto("/?replay=phantom");
  await expect(page.getByRole("alert")).toHaveText(/didn't finish loading/);
  await page.waitForTimeout(500);
  expect(loads).toBe(2);
  await page.unroute(/\/assets\/replay-/);
  await page.getByRole("button", { name: "Reload" }).click();
  await page.getByTestId("replay-banner").waitFor();
});

test("no reload at all when the browser blocks session storage", async ({ page }) => {
  let loads = 0;
  page.on("domcontentloaded", () => loads++);
  await page.addInitScript(() => {
    Object.defineProperty(window, "sessionStorage", {
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    });
  });
  await page.route(/\/assets\/app-/, (r) => r.abort());
  await page.goto("/app");
  await expect(page.getByRole("alert")).toHaveText(/didn't finish loading/);
  expect(loads).toBe(1);
});
