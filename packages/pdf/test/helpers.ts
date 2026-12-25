/**
 * Shared scaffolding for the exporter tests: bundled font bytes, a loaded registry, and a US
 * Letter fixture. Also the only place a test may touch `node:fs` (the rule applies to `src/`).
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseDocument, type Document } from "@opub/core";
import {
  BUNDLED_FONTS,
  loadFontRegistry,
  type FontBinaryLoader,
  type FontRegistry,
} from "@opub/templates";

const here = path.dirname(fileURLToPath(import.meta.url));

/** `packages/templates/fonts` — the bundled face directory. */
export const FONTS_DIR = path.resolve(here, "..", "..", "templates", "fonts");

/** Reads one bundled face from disk. */
export const readFontBinary: FontBinaryLoader = async (file) =>
  new Uint8Array(await readFile(path.join(FONTS_DIR, file)));

/** Loads every bundled face into a fresh registry. */
export async function loadTestRegistry(): Promise<FontRegistry> {
  return loadFontRegistry(BUNDLED_FONTS, readFontBinary);
}

export interface ParagraphSpec {
  readonly id: string;
  readonly text: string;
  readonly fontSizePt?: number;
  readonly lineHeight?: number;
}

export interface LetterDocOptions {
  readonly paragraphs: readonly ParagraphSpec[];
  /** Number of pages; every page gets the same one text frame. */
  readonly pageCount?: number;
  readonly frame?: Record<string, unknown>;
}

/** A 612×792 US Letter document with one text frame per page at a known position. */
export function letterDoc(options: LetterDocOptions): Document {
  const pageCount = options.pageCount ?? 1;
  return parseDocument({
    schemaVersion: 1,
    id: "pdf-letter-doc",
    title: "PDF letter test",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {
      s: {
        id: "s",
        paragraphs: options.paragraphs.map((paragraph) => ({
          id: paragraph.id,
          lineHeight: paragraph.lineHeight ?? 1.5,
          runs: [{ text: paragraph.text, fontSizePt: paragraph.fontSizePt ?? 12 }],
        })),
      },
    },
    masterPages: {},
    pages: Array.from({ length: pageCount }, (_unused, index) => ({
      id: `pg${index}`,
      objects: [
        {
          id: `tf${index}`,
          type: "text",
          x: 72,
          y: 72,
          width: 468,
          height: 648,
          storyId: "s",
          ...(options.frame ?? {}),
        },
      ],
    })),
    assets: {},
  });
}
