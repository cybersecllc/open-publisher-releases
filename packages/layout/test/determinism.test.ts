/**
 * GUARD: the same document must produce byte-identical layout output, in this process and in
 * another one.
 *
 * Two things can silently break this and neither shows up in an ordinary assertion:
 *
 *   1. **Iteration order.** Anything that walks `Object.keys` of a map built at runtime, or pushes
 *      into a shared container, reorders output between two calls in the same process.
 *   2. **Float drift.** A layout that sums unrounded advances in a different order produces a
 *      different last bit, which is enough to flip a line break and to make the PDF differ from
 *      the canvas.
 *
 * The cross-process half also catches state that leaks between layouts: a module-level cache, a
 * counter, or a registry mutated by the previous run would change the second process's output.
 *
 * The child process runs the same TypeScript sources, transpiled with the repo's own TypeScript
 * (there is no build step for these packages), so it exercises the real algorithm rather than a
 * re-implementation of it.
 */
import { spawnSync } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import { layoutDocument } from "../src/index.js";

import { FONTS_DIR, loadTestRegistry } from "./helpers.js";
import { emitLayoutRuntime } from "./transpile.js";
// The golden fixture documents are plain data shared across packages; there is no path alias for them.
import { newsletter } from "../../core/test/fixtures/documents.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const workDir = path.join(here, ".tmp-determinism");

const CHILD = `
import { readFile } from "node:fs/promises";
import path from "node:path";

import { layoutDocument } from "./layout.js";
import { loadFontRegistry } from "./fontRegistry.js";
import { BUNDLED_FONTS } from "./fonts.js";

const [docPath, fontsDir] = process.argv.slice(2);
const doc = JSON.parse(await readFile(docPath, "utf8"));
const registry = await loadFontRegistry(BUNDLED_FONTS, async (file) =>
  new Uint8Array(await readFile(path.join(fontsDir, file))),
);

process.stdout.write(JSON.stringify(layoutDocument(doc, registry)));
`;

/** Writes the layout runtime as JavaScript next to the test, so a child `node` can import it. */
async function emitChildProgram(): Promise<string> {
  await emitLayoutRuntime(workDir);
  const childPath = path.join(workDir, "child.mjs");
  await writeFile(childPath, CHILD, "utf8");
  return childPath;
}

describe("determinism guard", () => {
  let registry: FontRegistry;
  let doc: Document;
  let docPath: string;
  let childPath: string;

  beforeAll(async () => {
    // A cancelled earlier run can leave transpiled output in the scratch dir; drop it before
    // writing so a stale module can never be imported by the child process.
    await rm(workDir, { recursive: true, force: true });
    registry = await loadTestRegistry();
    doc = parseDocument(newsletter);
    childPath = await emitChildProgram();
    docPath = path.join(workDir, "document.json");
    await writeFile(docPath, JSON.stringify(doc), "utf8");
  }, 60_000);

  afterAll(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it("lays out the newsletter identically twice in one process", () => {
    const first = JSON.stringify(layoutDocument(doc, registry));
    const second = JSON.stringify(layoutDocument(doc, registry));

    expect(second).toBe(first);
    expect(first.length).toBeGreaterThan(100);
  });

  it("lays out the newsletter identically in a second process", () => {
    const inProcess = JSON.stringify(layoutDocument(doc, registry));

    const child = spawnSync(process.execPath, [childPath, docPath, FONTS_DIR], {
      cwd: workDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
    });

    expect(child.stderr).toBe("");
    expect(child.signal).toBeNull();
    expect(child.status).toBe(0);
    // Byte-for-byte: key order, array order, and every float's last digit.
    expect(child.stdout).toBe(inProcess);
  }, 60_000);
});
