#!/usr/bin/env node
/**
 * Builds the existing web app and mirrors its output into the development repository's dist.
 *
 * The desktop package owns no UI of its own: the shell loads the real `apps/web` build.
 * Tauri serves exactly one `frontendDist` directory and the development repository's dist sits outside this
 * package, so the build is copied here as a generated, git-ignored artifact. The copy then
 * gets one appended tag — `bridge.js` — which is how desktop plumbing reaches the app
 * without editing `apps/web`.
 *
 * Absolute asset URLs (`/assets/...`) come out of the web build unchanged, which is why the
 * mirror lives at the root of `frontendDist` rather than in a subdirectory.
 *
 * Pass `--no-build` to re-copy an existing the development repository's dist (e.g. after a watch build).
 */
import { cp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { injectBridge } from "./inject-bridge.mjs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, "..");
const repoRoot = resolve(desktopDir, "../..");
const webDist = join(repoRoot, "apps/web/dist");
const target = join(desktopDir, "dist");
const bridgeTag = '<script type="module" src="/bridge.js"></script>';
const shouldBuild = !process.argv.includes("--no-build");

if (shouldBuild) {
  execFileSync("pnpm", ["--filter", "@opub/web", "build"], {
    cwd: repoRoot,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
} else {
  try {
    await stat(join(webDist, "index.html"));
  } catch {
    console.error(`sync-web: ${webDist}/index.html is missing — run pnpm build first.`);
    process.exit(1);
  }
}

await rm(target, { recursive: true, force: true });
await cp(webDist, target, { recursive: true });
await cp(join(desktopDir, "frontend/bridge.js"), join(target, "bridge.js"));

const indexPath = join(target, "index.html");
const html = await readFile(indexPath, "utf8");
try {
  // Before the last `</body>`, and only once: a re-run over a patched copy must not add a second
  // bridge that would register a second listener for `opub://open-path`.
  await writeFile(indexPath, injectBridge(html, bridgeTag));
} catch (error) {
  console.error(`sync-web: ${indexPath}: ${error.message}`);
  process.exit(1);
}

console.log(`sync-web: apps/web/dist -> apps/desktop/dist (+ bridge.js tag)`);
