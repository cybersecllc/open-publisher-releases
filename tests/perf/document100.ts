/**
 * The 100-page performance fixture (issue #651): a deterministic, committed **builder**, never a
 * multi-megabyte blob.
 *
 * Every perf guard in the repo before this one measured a 16-page newsletter. A real brochure or
 * annual report reaches the shape this module builds — 100 pages, 500 page-level text frames, 200
 * image frames, 50 tables, an 8-page linked chain, 40 pages carrying a page part — and that is the
 * shape whose cost a customer discovers first when it degrades.
 *
 * ## Rules this module follows
 *
 * 1. **The schema is the model.** The document is returned by `parseDocument`, never as a
 *    hand-written `as Document` literal, so a fixture cannot drift from the zod model and every
 *    default (`wrap`, `columns`, `paddingPt`, ...) is applied exactly as the editor applies it.
 * 2. **Determinism is a contract.** One seeded 32-bit LCG drives every word, table cell and colour;
 *    there is no `Math.random`, no clock and no iteration over object keys. `buildDocument100()`
 *    twice in one process produces identical JSON, and {@link buildOpub100} adds the fixed-clock
 *    `.opub` container bytes on top of that. `tests/perf/document100.test.ts` pins both.
 * 3. **Points are canonical.** Every coordinate is in points (1in = 72pt); nothing here converts.
 * 4. **Images are small but real.** Eight 32×24 PNGs are built with the PNG container format
 *    directly (stored DEFLATE blocks, so the bytes do not depend on a zlib compression level).
 *    They are handed to `exportToPdf` as `images`, keyed by asset id, so the exporter embeds real
 *    raster images without a per-run disk read.
 *
 * Not a `*.test.ts` file, so vitest does not collect it as a suite.
 */
import { deflateSync } from "node:zlib";

import {
  parseDocument,
  serializeOpub,
  sha256Hex,
  type Document,
  type PageObjectInput,
} from "@opub/core";

// ---------------------------------------------------------------------------------------------
// Shape of the document
// ---------------------------------------------------------------------------------------------

/** Pages in the fixture. */
export const FIXTURE_PAGE_COUNT = 100;
/** Text frames on pages (the chain frame is one of the five on pages 0–7). */
export const FIXTURE_TEXT_FRAMES = 500;
/** Image frames: two per page. */
export const FIXTURE_IMAGE_FRAMES = 200;
/** Tables, one each on pages 0–49. */
export const FIXTURE_TABLES = 50;
/** Pages carrying a page part (a group: rule, caption frame, rule) — pages 4–43. */
export const FIXTURE_PAGE_PART_PAGES = 40;
/** Length of the linked-text-frame chain: one frame on each of pages 0–7. */
export const FIXTURE_CHAIN_PAGES = 8;
/** Distinct embedded PNG assets the 200 image frames share. */
export const FIXTURE_IMAGE_ASSETS = 8;

/** Word per page for the plain body frames: roughly 8 lines of 12 pt copy. */
const WORDS_PER_FRAME = 58;
/** Paragraph roll size inside a frame story. */
const PARAGRAPHS_PER_FRAME = 3;

/** Deterministic 32-bit LCG, the same generator the perf references use. */
function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state;
  };
}

const VOCABULARY = [
  "council",
  "approves",
  "riverside",
  "park",
  "campaign",
  "work",
  "begins",
  "spring",
  "plan",
  "keeps",
  "boathouse",
  "footbridge",
  "bank",
  "residents",
  "comment",
  "month",
  "town",
  "hall",
  "post",
  "committee",
  "budget",
  "volunteers",
  "weekend",
  "market",
  "library",
  "school",
  "bridge",
  "garden",
  "trust",
  "meeting",
  "public",
  "draft",
  "survey",
  "grant",
  "trail",
  "harbour",
  "festival",
  "archive",
  "depot",
  "orchard",
] as const;

/** One paragraph of prose: `count` words from the fixed vocabulary, capitalised and punctuated. */
function sentence(random: () => number, count: number): string {
  const words: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const word = VOCABULARY[random() % VOCABULARY.length] as string;
    words.push(index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word);
  }
  return `${words.join(" ")}.`;
}

// ---------------------------------------------------------------------------------------------
// PNG assets
// ---------------------------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let index = 0; index < 4; index += 1) out[4 + index] = type.charCodeAt(index);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/**
 * A valid 8-bit RGB PNG of a solid colour.
 *
 * The pixel scanlines are deflated with `level: 0` (stored blocks): the output is byte-identical
 * for the same input regardless of the zlib build, which a compressed stream does not promise. At
 * 32×24 the size difference is a couple of kilobytes and the fixture stays a builder, not a blob.
 */
function solidPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
): Uint8Array {
  const stride = width * 3 + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      const at = y * stride + 1 + x * 3;
      raw[at] = rgb[0];
      raw[at + 1] = rgb[1];
      raw[at + 2] = rgb[2];
    }
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const chunks = [
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw, { level: 0 }))),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const png = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    png.set(chunk, at);
    at += chunk.length;
  }
  return png;
}

/** Width / height of every fixture PNG, in pixels. */
export const FIXTURE_IMAGE_WIDTH_PX = 32;
export const FIXTURE_IMAGE_HEIGHT_PX = 24;

let cachedAssets: Record<string, Uint8Array> | undefined;

/** The eight PNG assets, keyed by asset id. Built once; every call returns the same bytes. */
export function fixtureImageBytes(): Record<string, Uint8Array> {
  if (cachedAssets !== undefined) return cachedAssets;
  const assets: Record<string, Uint8Array> = {};
  for (let index = 0; index < FIXTURE_IMAGE_ASSETS; index += 1) {
    assets[`img-${index}`] = solidPng(FIXTURE_IMAGE_WIDTH_PX, FIXTURE_IMAGE_HEIGHT_PX, [
      40 + index * 24,
      90 + index * 12,
      150 - index * 14,
    ]);
  }
  cachedAssets = assets;
  return assets;
}

// ---------------------------------------------------------------------------------------------
// Document builder
// ---------------------------------------------------------------------------------------------

const PAGE_WIDTH_PT = 612;
const PAGE_HEIGHT_PT = 792;
const MARGIN_PT = 54;
const COLUMN_WIDTH_PT = 246;

/** A plain body frame: one story of three paragraphs of ~58 words. */
function bodyFrame(
  page: number,
  slot: number,
  x: number,
  y: number,
  width: number,
  height: number,
  stories: Record<string, unknown>,
  random: () => number,
): PageObjectInput {
  const storyId = `s-${page}-${slot}`;
  const paragraphs: unknown[] = [];
  for (let paragraph = 0; paragraph < PARAGRAPHS_PER_FRAME; paragraph += 1) {
    paragraphs.push({
      id: `p-${page}-${slot}-${paragraph}`,
      styleId: "body",
      runs: [{ text: sentence(random, Math.ceil(WORDS_PER_FRAME / PARAGRAPHS_PER_FRAME)) }],
    });
  }
  stories[storyId] = { id: storyId, paragraphs };
  return { id: `tf-${page}-${slot}`, type: "text", x, y, width, height, storyId };
}

/** The chain body: long enough to flow through eight linked frames and still overflow. */
function chainStories(): Record<string, unknown> {
  const random = makeRandom(0x5eed_0c4a);
  const paragraphs: unknown[] = [];
  for (let index = 0; index < 80; index += 1) {
    paragraphs.push({
      id: `chain-p-${index}`,
      styleId: "body",
      runs: [{ text: sentence(random, 24) }],
    });
  }
  return { "chain-story": { id: "chain-story", paragraphs } };
}

/** A 4 × 8 table: header row plus seven body rows, four columns. */
function tableObject(page: number): PageObjectInput {
  const random = makeRandom(0x7ab1e + page);
  const rows = 8;
  const cols = 4;
  const cells: unknown[][] = [];
  for (let row = 0; row < rows; row += 1) {
    const line: unknown[] = [];
    for (let col = 0; col < cols; col += 1) {
      line.push({
        text: row === 0 ? `Column ${col + 1}` : VOCABULARY[random() % VOCABULARY.length],
        align: col === 0 ? "left" : "right",
      });
    }
    cells.push(line);
  }
  return {
    id: `tbl-${page}`,
    type: "table",
    x: MARGIN_PT,
    y: 522,
    width: PAGE_WIDTH_PT - MARGIN_PT * 2,
    height: rows * 18,
    rows,
    cols,
    colWidthsPt: [180, 108, 108, 108],
    rowHeightsPt: Array.from({ length: rows }, () => 18),
    cells,
    headerRows: 1,
    borderColor: "#334155",
    borderWidthPt: 1,
    headerRowFill: "#e2e8f0",
    alternatingRowFill: "#f8fafc",
  };
}

/** A page part: the shape `Page parts…` inserts — a rule, a caption frame and a rule, as a group. */
function pagePart(page: number, stories: Record<string, unknown>, random: () => number) {
  const storyId = `part-${page}`;
  stories[storyId] = {
    id: storyId,
    paragraphs: [
      { id: `part-${page}-p0`, styleId: "body", runs: [{ text: sentence(random, 16) }] },
    ],
  };
  return {
    id: `partgroup-${page}`,
    type: "group" as const,
    x: MARGIN_PT,
    y: 676,
    width: PAGE_WIDTH_PT - MARGIN_PT * 2,
    height: 56,
    children: [
      {
        id: `part-rule-top-${page}`,
        type: "shape" as const,
        shapeKind: "rect" as const,
        x: 0,
        y: 0,
        width: PAGE_WIDTH_PT - MARGIN_PT * 2,
        height: 1,
        fillColor: "#0f172a",
      },
      {
        id: `part-caption-${page}`,
        type: "text" as const,
        x: 0,
        y: 10,
        width: PAGE_WIDTH_PT - MARGIN_PT * 2,
        height: 34,
        storyId,
      },
      {
        id: `part-rule-bottom-${page}`,
        type: "shape" as const,
        shapeKind: "rect" as const,
        x: 0,
        y: 52,
        width: PAGE_WIDTH_PT - MARGIN_PT * 2,
        height: 1,
        fillColor: "#0f172a",
      },
    ],
  };
}

/**
 * The 100-page fixture.
 *
 * Layout per page: two body bands (2 + 2 frames), one full-width band (1 frame), two image frames,
 * a table on pages 0–49 and a page part on pages 4–43. On pages 0–19 the first image sits inside the
 * full-width band with `top-and-bottom` wrap, so the wrap-exclusion path is exercised at scale. On
 * pages 0–7 the fifth frame is a node in an eight-page linked chain.
 */
export function buildDocument100(): Document {
  const random = makeRandom(0x651_2026);
  const stories: Record<string, unknown> = chainStories();
  const pages: unknown[] = [];
  const assets: Record<string, unknown> = {};
  const imageBytes = fixtureImageBytes();

  for (const [assetId, bytes] of Object.entries(imageBytes)) {
    assets[assetId] = {
      id: assetId,
      filename: `${assetId}.png`,
      mimeType: "image/png",
      widthPx: FIXTURE_IMAGE_WIDTH_PX,
      heightPx: FIXTURE_IMAGE_HEIGHT_PX,
      sha256: sha256Hex(bytes),
    };
  }

  for (let page = 0; page < FIXTURE_PAGE_COUNT; page += 1) {
    const objects: PageObjectInput[] = [];

    // Two bands of two frames, then the full-width band: five text frames per page.
    objects.push(bodyFrame(page, 0, MARGIN_PT, 54, COLUMN_WIDTH_PT, 120, stories, random));
    objects.push(bodyFrame(page, 1, 312, 54, COLUMN_WIDTH_PT, 120, stories, random));
    objects.push(bodyFrame(page, 2, MARGIN_PT, 186, COLUMN_WIDTH_PT, 120, stories, random));
    objects.push(bodyFrame(page, 3, 312, 186, COLUMN_WIDTH_PT, 120, stories, random));
    if (page < FIXTURE_CHAIN_PAGES) {
      objects.push({
        id: `chain-${page}`,
        type: "text",
        x: MARGIN_PT,
        y: 318,
        width: PAGE_WIDTH_PT - MARGIN_PT * 2,
        height: 100,
        storyId: "chain-story",
        showContinuedOn: true,
        showContinuedFrom: true,
        prevFrameId: page === 0 ? null : `chain-${page - 1}`,
        nextFrameId: page === FIXTURE_CHAIN_PAGES - 1 ? null : `chain-${page + 1}`,
      });
    } else {
      objects.push(
        bodyFrame(page, 4, MARGIN_PT, 318, PAGE_WIDTH_PT - MARGIN_PT * 2, 100, stories, random),
      );
    }

    // Two image frames. On 20 pages the first sits in the text band with wrap enabled.
    const wrapped = page % 5 === 0;
    objects.push({
      id: `imgf-${page}-0`,
      type: "image",
      x: MARGIN_PT,
      y: wrapped ? 306 : 430,
      width: wrapped ? 120 : COLUMN_WIDTH_PT,
      height: wrapped ? 80 : 80,
      assetId: `img-${page % FIXTURE_IMAGE_ASSETS}`,
      fit: "contain",
      ...(wrapped ? { wrap: { mode: "top-and-bottom" as const, marginPt: 6 } } : {}),
    });
    objects.push({
      id: `imgf-${page}-1`,
      type: "image",
      x: 312,
      y: 430,
      width: COLUMN_WIDTH_PT,
      height: 80,
      assetId: `img-${(page + 3) % FIXTURE_IMAGE_ASSETS}`,
      fit: "cover",
    });

    if (page < FIXTURE_TABLES) objects.push(tableObject(page));
    if (page >= 4 && page < 4 + FIXTURE_PAGE_PART_PAGES) {
      objects.push(pagePart(page, stories, random) as unknown as PageObjectInput);
    }

    pages.push({ id: `pg-${page}`, objects });
  }

  return parseDocument({
    schemaVersion: 1,
    id: "perf-100",
    title: "100-page performance fixture",
    displayUnit: "pt",
    pageSetup: {
      widthPt: PAGE_WIDTH_PT,
      heightPt: PAGE_HEIGHT_PT,
      facingPages: true,
      margins: { top: MARGIN_PT, bottom: MARGIN_PT, inside: MARGIN_PT, outside: MARGIN_PT },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: {
      paragraph: {
        body: { id: "body", name: "Body", align: "justify", lineHeight: 1.2, spaceAfterPt: 4 },
        heading: { id: "heading", name: "Heading", align: "left", lineHeight: 1.1 },
      },
      character: {},
    },
    stories,
    masterPages: {},
    pages,
    assets,
  });
}

/**
 * The one edit a perf run applies before the incremental measurement: a word changed in the first
 * paragraph of page 50's first story. That is exactly what the editor's command path leaves behind
 * — a new document identity with one story rewritten — so the timed pass exercises the same
 * invalidation the `layoutCache` sees.
 */
export function editOneParagraph(document: Document, pageIndex = 50): Document {
  const edited = structuredClone(document) as Document;
  const page = edited.pages[pageIndex];
  if (page === undefined) throw new Error(`fixture has no page ${pageIndex}`);
  const frame = page.objects.find((object) => object.type === "text");
  if (frame === undefined || frame.type !== "text") {
    throw new Error(`page ${pageIndex} has no text frame`);
  }
  const story = edited.stories[frame.storyId];
  if (story === undefined || story.paragraphs.length === 0) {
    throw new Error(`story ${frame.storyId} has no paragraphs`);
  }
  const first = story.paragraphs[0] as { runs: { text: string }[] };
  first.runs[0]!.text = `Edited ${first.runs[0]!.text}`;
  return edited;
}

/**
 * The fixture as an `.opub` archive plus the bytes it embeds.
 *
 * `now` is fixed so `serializeOpub`'s manifest timestamps are fixed, which is what makes the
 * container bytes a determinism contract rather than a timestamp.
 */
export function buildOpub100(): {
  document: Document;
  assets: Record<string, Uint8Array>;
  bytes: Uint8Array;
} {
  const document = buildDocument100();
  const assets = fixtureImageBytes();
  const bytes = serializeOpub({
    document,
    assets,
    appVersion: "0.0.0-perf",
    now: () => new Date("2026-12-27T00:00:00.000Z"),
  });
  return { document, assets, bytes };
}

/** Counts the shapes a guard asserts on, so a fixture that silently thinned out fails on shape. */
export interface FixtureCounts {
  readonly pages: number;
  readonly textFrames: number;
  readonly imageFrames: number;
  readonly tables: number;
  readonly pagePartPages: number;
  readonly chainFrames: number;
  readonly stories: number;
}

/** Walks the built document and counts what it actually contains (groups included). */
export function countFixture(document: Document): FixtureCounts {
  let textFrames = 0;
  let imageFrames = 0;
  let tables = 0;
  let pagePartPages = 0;
  let chainFrames = 0;

  const walk = (objects: readonly unknown[]): void => {
    for (const object of objects) {
      const record = object as { type?: string; children?: unknown[]; nextFrameId?: unknown };
      if (record.type === "text") {
        textFrames += 1;
        if (record.nextFrameId !== undefined) chainFrames += 1;
      } else if (record.type === "image") imageFrames += 1;
      else if (record.type === "table") tables += 1;
      else if (record.type === "group" && Array.isArray(record.children)) walk(record.children);
    }
  };

  for (const page of document.pages) {
    walk(page.objects);
    if (
      page.objects.some((object) => object.type === "group" && object.id.startsWith("partgroup-"))
    ) {
      pagePartPages += 1;
    }
  }

  return {
    pages: document.pages.length,
    textFrames,
    imageFrames,
    tables,
    pagePartPages,
    chainFrames,
    stories: Object.keys(document.stories).length,
  };
}
