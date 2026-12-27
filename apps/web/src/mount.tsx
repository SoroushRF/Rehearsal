import { type ReactNode, StrictMode } from "react";
import { createRoot } from "react-dom/client";

export function mount(page: ReactNode) {
  // biome-ignore lint/style/noNonNullAssertion: root element is in index.html
  createRoot(document.getElementById("root")!).render(<StrictMode>{page}</StrictMode>);
}
