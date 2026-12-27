import "./index.css";
import { type Route, routeFor } from "./route";

/**
 * Each page is its own chunk, so the public ones never download sign-in, the live app or the
 * fixtures. A map, not if/else: the bundler folds branches into one import and preloads them all.
 */
const pages: Record<Route, () => Promise<unknown>> = {
  landing: () => import("./pages/landing"),
  replay: () => import("./pages/replay"),
  app: () => import("./pages/app"),
};

const RELOADED = "rehearsal:page-reloaded";

pages[routeFor(window.location.pathname, window.location.search)]().then(loaded, failed);

function loaded() {
  try {
    sessionStorage.removeItem(RELOADED);
  } catch {} // Storage is blocked; `failed` never reloads then.
}

/**
 * A deploy may have replaced the chunk this HTML names, or the connection dropped. Nothing is on
 * the page yet, so reload once for the current HTML. If that fails too, say so.
 */
function failed(error: unknown) {
  if (navigator.onLine && firstFailure()) window.location.reload();
  else showFailure();
  throw error;
}

function firstFailure() {
  try {
    if (sessionStorage.getItem(RELOADED)) return false;
    sessionStorage.setItem(RELOADED, "1");
    return true;
  } catch {
    return false;
  }
}

/** Plain DOM: React may be the part that didn't load. */
function showFailure() {
  const box = document.createElement("main");
  box.className = "mx-auto max-w-xl px-4 py-16 text-ink";
  const message = document.createElement("p");
  message.setAttribute("role", "alert");
  message.textContent = "This page didn't finish loading. Check your connection and try again.";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "mt-4 font-semibold text-accent underline";
  button.textContent = "Reload";
  button.onclick = () => window.location.reload();
  box.append(message, button);
  document.getElementById("root")?.replaceChildren(box);
}
