/**
 * Parity guards: the exporter must contain no line-breaking or text-measuring code.
 *
 * Layout produces absolute positions; the renderer places glyphs at them. Any breaker, wrapper,
 * text-shaper or measurement call in `packages/pdf/src` would be a second source of line geometry
 * (or of point size) and could silently disagree with the canvas, so this test fails the build if
 * one appears — by import, by a local implementation, or by re-measuring a run's advance. Comments
 * are stripped first, so prose may still talk about line breaking and measurement.
 */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(here, "..", "src");

/** Breaker/shaper identifiers the exporter must never name. */
const BANNED_IDENTIFIERS = [
  "breakLines",
  "breakStyledLines",
  "breakIntoLines",
  "lineBreak",
  "lineBreakText",
  "wrapText",
  "wrapStyledLines",
  "shapeText",
] as const;

/**
 * Measurement/shaping identifiers the exporter must never name either (the no-measure rule): it
 * paints `run.widthPt`, `run.fontSizePt` and `run.x` as the layout produced them. `fontkit.create`
 * and `glyphForCodePoint` would be re-opening the shaping engine inside the PDF package, and
 * `widthOfTextAtSize` is how a run's size used to be recovered from its advance — the exact
 * re-measurement that turned a soft-hyphenated 12 pt run into 12.913.
 */
const BANNED_MEASURE_IDENTIFIERS = [
  "widthOfTextAtSize",
  "fontkit.create",
  "glyphForCodePoint",
] as const;

/** Escapes a literal identifier for embedding in a `RegExp`. */
function escapeForRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function listSourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listSourceFiles(full)));
    } else if (entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files.sort();
}

/** Removes block and line comments so documentation never trips the guard. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
}

function importSpecifiers(code: string): { clause: string; specifier: string }[] {
  const found: { clause: string; specifier: string }[] = [];
  const pattern = /\b(?:import|export)\s+([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
  let match = pattern.exec(code);
  while (match !== null) {
    found.push({ clause: (match[1] as string).trim(), specifier: match[2] as string });
    match = pattern.exec(code);
  }
  return found;
}

describe("packages/pdf/src has no line-breaking code", () => {
  it("lists the exporter sources", async () => {
    const files = await listSourceFiles(SRC_DIR);
    expect(files.map((file) => path.basename(file))).toEqual(
      expect.arrayContaining(["coords.ts", "index.ts", "render.ts"]),
    );
  });

  it("imports @opub/layout for types only", async () => {
    const files = await listSourceFiles(SRC_DIR);
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const code = stripComments(await readFile(file, "utf8"));
      for (const { clause, specifier } of importSpecifiers(code)) {
        if (specifier !== "@opub/layout" && !specifier.startsWith("@opub/layout/")) continue;
        expect(specifier, `${file} imports a layout subpath`).toBe("@opub/layout");
        expect(clause, `${file} must not import layout at runtime`).toMatch(/^type\b/);
      }

      // A dynamic import would slip past the static check.
      expect(code, `${file} dynamically imports layout`).not.toMatch(
        /import\s*\(\s*["']@opub\/layout/,
      );
    }
  });

  it("defines no breaker, wrapper or shaper", async () => {
    const files = await listSourceFiles(SRC_DIR);
    for (const file of files) {
      const code = stripComments(await readFile(file, "utf8"));
      for (const identifier of BANNED_IDENTIFIERS) {
        expect(code, `${file} references ${identifier}`).not.toMatch(
          new RegExp(`\\b${identifier}\\b`),
        );
      }
    }
  });

  it("measures and shapes nothing itself (no-measure rule)", async () => {
    const files = await listSourceFiles(SRC_DIR);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const code = stripComments(await readFile(file, "utf8"));
      for (const identifier of BANNED_MEASURE_IDENTIFIERS) {
        expect(
          code,
          `${file} references ${identifier} — no-measure rule: the exporter must paint the layout's runs (x, widthPt, fontSizePt) and never measure or shape text itself`,
        ).not.toMatch(new RegExp(`\\b${escapeForRegExp(identifier)}\\b`));
      }
    }
  });
});
