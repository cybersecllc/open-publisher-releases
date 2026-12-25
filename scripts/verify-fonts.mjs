/**
 * Verifies the vendored font binaries against `packages/templates/fonts/manifest.json`.
 *
 * The layout engine's line breaking is only reproducible if the exact same glyph data ships to
 * Node and to the browser, so a drifting or corrupted TTF must fail CI rather than silently
 * re-wrap text. Run `pnpm fonts:verify` (also part of the CI gate).
 */
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EXPECTED_FACE_COUNT = 28;

const here = path.dirname(fileURLToPath(import.meta.url));
const fontDir = path.join(here, "..", "packages", "templates", "fonts");

const manifest = JSON.parse(await readFile(path.join(fontDir, "manifest.json"), "utf8"));
if (!Array.isArray(manifest.faces)) {
  throw new Error("manifest.json is missing a `faces` array");
}
if (manifest.faces.length !== EXPECTED_FACE_COUNT) {
  throw new Error(
    `manifest.json lists ${manifest.faces.length} faces, expected ${EXPECTED_FACE_COUNT}`,
  );
}

const problems = [];
for (const face of manifest.faces) {
  const filePath = path.join(fontDir, face.file);
  let bytes;
  try {
    bytes = await readFile(filePath);
  } catch {
    problems.push(`${face.file}: missing`);
    continue;
  }
  if (bytes.length !== face.bytes) {
    problems.push(`${face.file}: ${bytes.length} bytes on disk, manifest says ${face.bytes}`);
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== face.sha256) {
    problems.push(`${face.file}: sha256 ${digest} does not match manifest ${face.sha256}`);
  }
}

const onDisk = (await readdir(fontDir)).filter((name) => /\.(ttf|otf)$/i.test(name)).sort();
const declared = manifest.faces.map((face) => face.file).sort();
if (onDisk.join("\n") !== declared.join("\n")) {
  problems.push(
    `font directory does not match manifest.\n  on disk: ${onDisk.join(", ")}\n  manifest: ${declared.join(", ")}`,
  );
}

if (problems.length > 0) {
  console.error("Font verification failed:");
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error("\nRun `pnpm fonts:fetch` to restore the pinned binaries.");
  process.exit(1);
}

console.log(`Font verification passed: ${manifest.faces.length} faces match the manifest.`);
