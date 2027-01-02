import { cpSync, lstatSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const src = (pkg: string, file = "index.ts") => path.join(repoRoot, "packages", pkg, "src", file);

// Fonts are copied into public/ when this config loads, not symlinked. A git symlink is not
// portable to a Windows checkout: with core.symlinks=false git writes a one-line text file holding
// the target path, the dev server serves those ~33 bytes as "the font", and fontkit answers
// "Unknown font format". Copying 16 files on each dev/build/preview start is cheap and identical
// on both operating systems.
const fontsSource = path.join(repoRoot, "packages", "templates", "fonts");
const fontsTarget = path.join(here, "public", "fonts");
try {
  if (lstatSync(fontsTarget).isSymbolicLink()) unlinkSync(fontsTarget);
  else rmSync(fontsTarget, { recursive: true, force: true });
} catch {
  // Nothing to clear: the target did not exist yet.
}
cpSync(fontsSource, fontsTarget, { recursive: true });

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@opub/core": src("core"),
      "@opub/layout": src("layout"),
      // Subpaths first: "alias" is a prefix map, so "@opub/pdf/raster" must be listed before
      // "@opub/pdf", or the more general entry wins and rolldown resolves
      // the development repository's raster (error 20, "Not a directory").
      "@opub/pdf/image-optimize-browser": src("pdf", "imageOptimizeBrowser.ts"),
      "@opub/pdf/raster-browser": src("pdf", "rasterBrowser.ts"),
      "@opub/pdf/raster": src("pdf", "raster.ts"),
      "@opub/pdf": src("pdf"),
      "@opub/templates": src("templates"),
    },
  },
  server: { port: 5178, strictPort: true },
  preview: { port: 5178, strictPort: true },
});
