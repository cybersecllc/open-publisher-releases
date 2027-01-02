#!/usr/bin/env node
/**
 * Regenerates the M6 walkthrough artifacts under `docs/walkthrough/`.
 *
 * The gate test (the development repository's gate-m6 test) already runs the walkthrough in the pieces v1 composes;
 * this script is the same composition, written to disk so a human can open the PDFs without
 * building the app. It re-implements no layout, merge or imposition logic — it calls the entry
 * points the editor calls (`createTemplate`, `runMergeExport`, `runExport` +
 * `buildExportRequest`) and the rasteriser the export dialog calls (`rasterisePdf`).
 *
 * Usage, from the repo root:
 *
 *   node scripts/walkthrough.mjs
 *
 * TypeScript sources are loaded through Vite's SSR module runner, because every workspace package
 * points its `main` at its own `src/*.ts` and Node cannot resolve those import specifiers.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(root, "docs", "walkthrough");

/** The four records the walkthrough merges, one `Name` column: enough to prove `× n`. */
const RECORD_NAMES = ["Ada", "Grace", "Katherine"];
const CSV = ["Name", ...RECORD_NAMES].join("\n");

/**
 * The newsletter with one merge field in its masthead.
 *
 * This is a document edit, not a template feature: the template ships static text and the
 * walkthrough's step 3 binds `{{Name}}` into it, exactly as a user would.
 */
function bindMergeField(doc, storyId, text) {
  const story = doc.stories[storyId];
  if (story === undefined) throw new Error(`newsletter is missing ${storyId}`);
  const first = story.paragraphs[0];
  if (first === undefined || first.runs[0] === undefined) throw new Error(`${storyId} is empty`);
  return {
    ...doc,
    stories: {
      ...doc.stories,
      [storyId]: {
        ...story,
        paragraphs: [
          { ...first, runs: [{ ...first.runs[0], text }] },
          ...story.paragraphs.slice(1),
        ],
      },
    },
  };
}

async function loadGraph() {
  const server = await createServer({
    configFile: false,
    root,
    appType: "custom",
    resolve: { tsconfigPaths: true },
    server: { middlewareMode: true, hmr: false },
  });
  const load = async (relative) => server.ssrLoadModule(relative);

  const [{ expandDocument, parseCsv, parseDocument }, { layoutDocument }, { rasterisePdf }] =
    await Promise.all([
      load("/packages/core/src/index.ts"),
      load("/packages/layout/src/index.ts"),
      load("/packages/pdf/src/raster.ts"),
    ]);
  const { createTemplate } = await load("/packages/templates/src/index.ts");
  const { buildExportRequest } = await load("/apps/web/src/export/request.ts");
  const { runExport } = await load("/apps/web/src/export/runExport.ts");
  const { runMergeExport } = await load("/apps/web/src/mailmerge/mergeExport.ts");
  const { readFontBinary } = await load("/packages/pdf/test/helpers.ts");
  const { loadTestRegistry } = await load("/packages/layout/test/helpers.ts");

  return {
    expandDocument,
    parseCsv,
    parseDocument,
    layoutDocument,
    rasterisePdf,
    createTemplate,
    buildExportRequest,
    runExport,
    runMergeExport,
    readFontBinary,
    registry: await loadTestRegistry(),
    close: () => server.close(),
  };
}

async function main() {
  const lib = await loadGraph();
  try {
    // 1. Blank document — the walkthrough's starting point.
    const blank = lib.createTemplate("blank-letter");
    console.log(`step 1  blank letter        ${blank.pages.length} page`);

    // 2. Newsletter template — the polished four-page layout.
    const template = lib.createTemplate("newsletter");
    const templateLayout = lib.layoutDocument(template, lib.registry);
    console.log(
      `step 2  newsletter template  ${template.pages.length} pages, ` +
        `${templateLayout.warnings.length} layout warnings`,
    );

    // 3. Merge: the newsletter with one field, three CSV records → one 12-page PDF.
    const bound = lib.parseDocument(bindMergeField(template, "s-news-head", "Hello {{Name}}"));
    const table = lib.parseCsv(CSV);
    const merged = await lib.runMergeExport({
      document: bound,
      table,
      registry: lib.registry,
      kind: "pdf",
      loadFont: lib.readFontBinary,
    });
    // `expandDocument` is the engine call the preview uses; naming it here keeps the substitution
    // visible in the log without re-parsing the merged bytes.
    const { documents } = lib.expandDocument(bound, table);
    console.log(
      `step 3  merge               ${merged.recordCount} records × ` +
        `${merged.pagesPerRecord} pages = ${merged.pageCount} pages ` +
        `(${documents.length} expanded documents)`,
    );

    // 4. Booklet: the same four pages imposed saddle-stitch, two landscape sides.
    const booklet = await lib.runExport(template, templateLayout, {
      request: lib.buildExportRequest({
        mode: "booklet",
        pageRange: "all",
        bleed: false,
        crop: false,
        registration: false,
        pageCount: template.pages.length,
        title: template.title,
      }),
      loadFont: lib.readFontBinary,
    });
    const [page1] = await lib.rasterisePdf(booklet.bytes, {
      dpi: 72,
      format: "png",
      pages: [0],
    });
    if (page1 === undefined) throw new Error("the booklet produced no page to rasterise");
    console.log(`step 4  booklet             ${booklet.pageCount} sides, page 1 → PNG`);

    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(path.join(OUT_DIR, "newsletter-merged-3-records.pdf"), merged.bytes);
    await writeFile(path.join(OUT_DIR, "newsletter-booklet.pdf"), booklet.bytes);
    await writeFile(path.join(OUT_DIR, "newsletter-booklet-p1.png"), page1.bytes);
    console.log(`wrote three artifacts to ${path.relative(root, OUT_DIR)}/`);
  } finally {
    await lib.close();
  }
}

await main();
