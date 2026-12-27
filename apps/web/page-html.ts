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
 *   landing.html  the `Landing` component as static markup; its only script prefetches the others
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
        source: staticPage(html, landing, bundle),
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

function staticPage(html: string, body: string, bundle: Rolldown.OutputBundle): string {
  let page = replaceOnce(html, /<title>[^<]*<\/title>/, `<title>${LANDING_TITLE}</title>`);
  page = replaceOnce(page, /<div id="root"><\/div>/, `<div id="root">${body}</div>`);
  page = page.replace(/\s*<link rel="modulepreload"[^>]*>/g, "");
  return replaceOnce(page, /<script type="module"[^>]*><\/script>/, prefetch(html, bundle));
}

/**
 * The page exists to be left through one of its two links, so it fetches their code while someone
 * reads. Only after its own CSS and fonts, which it would otherwise compete with. `load` alone is
 * too early: it can fire before the first layout asks for the fonts, so this lays out first.
 */
function prefetch(html: string, bundle: Rolldown.OutputBundle): string {
  const entry = [...html.matchAll(/"\/(assets\/[^"]+\.js)"/g)].map((m) => m[1]);
  const pages = [...chunks(html, bundle, "replay"), ...chunks(html, bundle, "app")];
  const files = [...new Set([...entry, ...pages])].map((f) => `/${f}`);
  return `<script>
      addEventListener("load", async () => {
        if (navigator.connection?.saveData || !document.body.offsetHeight) return;
        await document.fonts.ready;
        for (const href of ${JSON.stringify(files)}) {
          const link = { rel: "prefetch", as: "script", crossOrigin: "", href };
          document.head.append(Object.assign(document.createElement("link"), link));
        }
      });
    </script>`;
}

function preload(html: string, bundle: Rolldown.OutputBundle, page: Route): string {
  const links = chunks(html, bundle, page).map(
    (f) => `  <link rel="modulepreload" crossorigin href="/${f}">`,
  );
  return replaceOnce(html, /<\/head>/, `${links.join("\n  ")}\n  </head>`);
}

/** Everything a page imports, except what the HTML already names. */
function chunks(html: string, bundle: Rolldown.OutputBundle, page: Route): string[] {
  const entry = Object.values(bundle).find(
    (c) => c.type === "chunk" && c.facadeModuleId?.endsWith(`/src/pages/${page}.tsx`),
  );
  if (!entry) throw new Error(`the build has no chunk for the ${page} page`);
  const files = new Set([entry.fileName]);
  for (const file of files) {
    const chunk = bundle[file];
    if (chunk?.type !== "chunk") continue;
    for (const f of chunk.imports) if (!html.includes(`"/${f}"`)) files.add(f);
  }
  return [...files];
}

/** Fails the build instead of shipping a page that silently missed a step. */
function replaceOnce(html: string, pattern: RegExp, by: string): string {
  if (html.match(new RegExp(pattern, "g"))?.length !== 1) throw new Error(`no single ${pattern}`);
  return html.replace(pattern, () => by);
}
