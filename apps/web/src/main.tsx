import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.js";
import { AppErrorBoundary } from "./components/AppErrorBoundary.js";
import { loadFontsOnce } from "./hooks/useBundledFonts.js";
import "./styles.css";

// Start the one font load at app start, not on first canvas paint: layout needs the registry, and
// every consumer (status bar, page canvases) shares this single in-flight promise.
void loadFontsOnce();

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("#root element is missing from index.html");
}

createRoot(rootElement).render(
  <StrictMode>
    {/* Above <App />: a render/layout throw anywhere in the editor lands on the recovery screen
        instead of a white window (#236). */}
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>,
);
