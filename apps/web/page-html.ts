import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Plugin, type Rolldown, runnerImport } from "vite";
import { LANDING_TITLE } from "./src/landing/title";
import { PAGE_FILE, type Route, routeFor } from "./src/route";

const LANDING = fileURLToPath(new URL("./src/landing/Landing.tsx", import.meta.url));

/**
 * Makes one HTML file per page from the built index.html (`PAGE_FILE`):
 *
 *   landing.html  the `Landing` component as static markup, without a script
 *   replay.html   index.html, and it already names the replay page's chunks
 *   index.html    the same for the app
 *
 * Naming the chunks saves the round trip in which main.ts would ask for them. index.html and
 * replay.html can still show every address, because main.ts decides.
 */
export function pageHtml(): Plugin {
  return {
    name: "rehearsal:page-html",
    enforce: "post",
    async generateBundle(_, bundle) {
      const index = bundle["index.html"];
      if (index?.type !== "asset") throw new Error("the build has no index.html");
      const html = String(index.source);
      const { module } = await runnerImport<typeof import("./src/landing/Landing")>(LANDING, {
        configFile: false,
      });
      const landing = renderToStaticMarkup(createElement(module.Landing));
      this.emitFile({
        type: "asset",
        fileName: PAGE_FILE.landing,
        source: staticPage(html, landing),
      });
      this.emitFile({
        type: "asset",
        fileName: PAGE_FILE.replay,
        source: preload(html, bundle, "replay"),
      });
      index.source = preload(html, bundle, "app");
    },
    /** `vite preview` (the browser tests) picks the file as the API does. The dev server doesn't. */
    configurePreviewServer(server) {
      server.middlewares.use((req, _res, next) => {
        const { pathname, search } = new URL(req.url ?? "/", "http://localhost");
        const route = routeFor(pathname, search);
        if (route !== "app") req.url = `/${PAGE_FILE[route]}`;
        next();
      });
    },
  };
}

function staticPage(html: string, body: string): string {
  let page = replaceOnce(html, /<title>[^<]*<\/title>/, `<title>${LANDING_TITLE}</title>`);
  page = replaceOnce(page, /<div id="root"><\/div>/, `<div id="root">${body}</div>`);
  page = page.replace(/\s*<link rel="modulepreload"[^>]*>/g, "");
  return replaceOnce(page, /\s*<script type="module"[^>]*><\/script>/, "");
}

function preload(html: string, bundle: Rolldown.OutputBundle, page: Route): string {
  const entry = Object.values(bundle).find(
    (c) => c.type === "chunk" && c.facadeModuleId?.endsWith(`/src/pages/${page}.tsx`),
  );
  if (!entry) throw new Error(`the build has no chunk for the ${page} page`);
  // Everything the page imports, except what the HTML already names.
  const files = new Set([entry.fileName]);
  for (const file of files) {
    const chunk = bundle[file];
    if (chunk?.type !== "chunk") continue;
    for (const f of chunk.imports) if (!html.includes(`"/${f}"`)) files.add(f);
  }
  const links = [...files].map((f) => `<link rel="modulepreload" crossorigin href="/${f}">\n  `);
  return replaceOnce(html, /<\/head>/, `  ${links.join("  ")}</head>`);
}

/** Fails the build instead of shipping a page that silently missed a step. */
function replaceOnce(html: string, pattern: RegExp, by: string): string {
  if (html.match(new RegExp(pattern, "g"))?.length !== 1) throw new Error(`no single ${pattern}`);
  return html.replace(pattern, () => by);
}
