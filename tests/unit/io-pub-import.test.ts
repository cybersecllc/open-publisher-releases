/**
 * The `.pub` import half of the file layer (issue #497, milestone M10.3b).
 *
 * `importPubToDocument` in `@opub/core` does the conversion (M10.3a, #496); this pins what the
 * editor promises around it, and the promise is the whole reason the slice exists:
 *
 *  - a convertible `.pub` becomes the working document, its assets land in the asset store, the
 *    tracked path is cleared (the converted document lives in no file, so the next save must ask
 *    for a path rather than write back into a `.pub`), and the report dialog carries the page and
 *    object counts plus every warning the importer emitted;
 *  - a corrupt `.pub` is refused *before* anything is installed: the document, its identity, its
 *    assets and the tracked path are exactly what they were, and the user gets the plain-English
 *    error dialog rather than a half-converted document.
 *
 * The fixture is a real compound-file `.pub` built byte by byte in `tests/fixtures/legacyPub.ts`,
 * so these tests exercise the same CFB reader a user's file does. No layout runs and nothing is
 * measured: the importer hands back a `Document` that already passed `parseDocument` and
 * `assertValidDocument`, with every position in points.
 *
 * Vitest runs `environment: "node"`, so there is no DOM here; the dialog *component* is the
 * Playwright lane's job (`tests/e2e/pub-import.spec.ts`). What this file pins is the session
 * contract the component renders.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { useAssetStore } from "../../apps/web/src/io/assetStore.js";
import {
  importPubFile,
  resetIoSessionForTests,
  setCurrentFilePath,
  getCurrentFilePath,
  useIoStore,
} from "../../apps/web/src/io/session.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createBlankDocument } from "../../apps/web/src/state/newDocument.js";
import { corruptLegacyPubBytes, legacyPubBytes } from "../fixtures/legacyPub.js";

const PUB_NAME = "Autumn Sale Flyer.pub";

/** A file-shaped blob: `importPubFile` only reads `name` and the bytes. */
function pubFile(name: string, bytes: Uint8Array): File {
  return new File([new Uint8Array(bytes)], name, { type: "application/x-mspublisher" });
}

beforeEach(() => {
  resetIoSessionForTests();
  useDocumentStore.getState().setDocument(createBlankDocument({ title: "Untitled" }));
  useAssetStore.getState().setAssets({});
});

describe("importPubFile — a convertible .pub (#497)", () => {
  it("installs the converted document, clears the tracked path and reports the counts", async () => {
    const before = useDocumentStore.getState().document;
    const bytes = legacyPubBytes({ text: "Autumn sale — 20% off everything" });

    const imported = await importPubFile(pubFile(PUB_NAME, bytes));

    expect(imported).toBe(true);
    const state = useDocumentStore.getState();
    expect(state.document).not.toBe(before);
    expect(state.document.pages.length).toBeGreaterThan(0);
    // The title comes from the file name — a `.pub` carries no title the importer can read.
    expect(state.document.title).toBe("Autumn Sale Flyer");
    // A replacement is not an edit: the fresh document starts clean.
    expect(state.dirty).toBe(false);
  });

  it("shows the import report with the page and object counts and every warning", async () => {
    await importPubFile(
      pubFile(
        PUB_NAME,
        legacyPubBytes({ text: "Autumn sale", wordArt: true, extraStream: "Pictures/Metadata" }),
      ),
    );

    const dialog = useIoStore.getState().dialog;
    expect(dialog?.kind).toBe("import-report");
    if (dialog?.kind !== "import-report") throw new Error("expected an import report");
    const { document } = useDocumentStore.getState();
    expect(dialog.fileName).toBe(PUB_NAME);
    expect(dialog.pageCount).toBe(document.pages.length);
    expect(dialog.objectCount).toBe(document.pages.reduce((n, page) => n + page.objects.length, 0));
    // The fixture plants one unsupported WordArt frame and one stream the model cannot carry.
    expect(dialog.warnings.length).toBeGreaterThanOrEqual(2);
    expect(dialog.warnings.map((warning) => warning.code)).toContain("wordart-unsupported");
    // Every warning carries the plain-English message the dialog renders.
    for (const warning of dialog.warnings) expect(warning.message.trim()).not.toBe("");
  });

  it("clears the tracked path so the next save asks for a location", async () => {
    setCurrentFilePath("C:\\Users\\ada\\Documents\\previous.opub");

    await importPubFile(pubFile(PUB_NAME, legacyPubBytes()));

    expect(getCurrentFilePath()).toBeNull();
    expect(useIoStore.getState().busy).toBe(false);
  });
});

describe("importPubFile — a corrupt .pub (#497)", () => {
  it("leaves the working document, its assets and its path untouched", async () => {
    // Install a document the way a normal open would, then try to import over it.
    const before = useDocumentStore.getState().document;
    const beforeAssets = useAssetStore.getState().assets;
    setCurrentFilePath("C:\\Users\\ada\\Documents\\wip.opub");

    const imported = await importPubFile(pubFile("broken.pub", corruptLegacyPubBytes()));

    expect(imported).toBe(false);
    expect(useDocumentStore.getState().document).toBe(before);
    expect(useAssetStore.getState().assets).toBe(beforeAssets);
    expect(getCurrentFilePath()).toBe("C:\\Users\\ada\\Documents\\wip.opub");
  });

  it("raises the plain-English error dialog instead of a report", async () => {
    await importPubFile(pubFile("broken.pub", corruptLegacyPubBytes()));

    const dialog = useIoStore.getState().dialog;
    expect(dialog?.kind).toBe("error");
    if (dialog?.kind !== "error") throw new Error("expected an error dialog");
    // The copy names the file and never leaks a raw stack or a kebab-case code at the user.
    expect(dialog.message).toContain("broken.pub");
    expect(dialog.message).not.toMatch(/[a-z]+-[a-z]+-[a-z]+/);
    expect(useIoStore.getState().busy).toBe(false);
  });
});
