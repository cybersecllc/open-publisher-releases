/**
 * Shared test scaffolding: a registry loaded from the bundled binaries, and the directory they
 * live in. Not a `*.test.ts` file, so vitest does not collect it as a suite.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BUNDLED_FONTS,
  loadFontRegistry,
  type FontBinaryLoader,
  type FontFaceRef,
  type FontRegistry,
} from "@opub/templates";

const here = path.dirname(fileURLToPath(import.meta.url));

/** `packages/templates/fonts` — the directory the bundled faces live in. */
export const FONTS_DIR = path.resolve(here, "..", "..", "templates", "fonts");

/** Reads a bundled face from disk (tests may use `node:fs`; `src/` may not). */
export const readFontBinary: FontBinaryLoader = async (file) =>
  new Uint8Array(await readFile(path.join(FONTS_DIR, file)));

/** Loads all 28 bundled faces into a fresh registry. */
export async function loadTestRegistry(): Promise<FontRegistry> {
  return loadFontRegistry(BUNDLED_FONTS, readFontBinary);
}

/** The default body face every fixture resolves to when it names no family. */
export const INTER_REGULAR: FontFaceRef = { family: "Inter", weight: 400, style: "normal" };
