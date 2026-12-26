/**
 * Styles panel helpers and their commands (issue #51).
 *
 * The panel itself is a thin render over `apps/web/src/styles/stylePanel.ts`, so these tests target
 * the two things that can actually break: what the list/apply-target derivation says, and whether
 * the commands it builds are the undoable `@opub/core` named-style commands. The second half runs
 * them through the real engine — first the core `DocumentStore`, then the web store the panel
 * dispatches through — and asserts undo restores the document byte-for-byte. No browser.
 */
import {
  CommandError,
  DocumentStore,
  parseDocument,
  resolveRunStyle,
  type Document,
  type PageObject,
} from "@opub/core";
import { buildNewsletter, createTemplate, TEMPLATE_IDS } from "@opub/templates";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";

import {
  appliedStyleId,
  applyStyleCommands,
  characterStyleLinkCommand,
  createStyleCommand,
  deleteStyleCommand,
  initialPickerStyle,
  namedStyles,
  pickerSelection,
  renameStyleCommand,
  scopeParagraphCount,
  scopeSummary,
  selectionScopes,
  selectionStyleValues,
  styleEditorIssue,
  styleEditorValues,
  styleEntries,
  styleFieldCommand,
  styleIdFor,
  stylePreview,
  styleReferenceCount,
  updateStyleCommand,
} from "../../apps/web/src/styles/stylePanel.js";
import { resetEditingForTests } from "../../apps/web/src/editing/editor.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import {
  contrastRatio,
  contrastTextOn,
  PREVIEW_SWATCH_BG,
  StylesPanelView,
} from "../../apps/web/src/components/StylesPanel.js";

/**
 * `body` is used by `main-1`, `heading` links the `accent` character style and is used by nothing,
 * `accent` is referenced once by a run and once by `heading`'s `characterStyleId`, `spare` and
 * `empty` are unreferenced. `blank` has no paragraphs, so it can never be an apply target.
 */
function buildDocument(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "styles-doc",
    title: "Styles panel",
    pageSetup: {
      widthPt: 400,
      heightPt: 400,
      margins: { top: 20, bottom: 20, inside: 20, outside: 20 },
    },
    styles: {
      paragraph: {
        body: { id: "body", name: "Body", fontSizePt: 11 },
        heading: { id: "heading", name: "Heading", characterStyleId: "accent" },
        empty: { id: "empty", name: "Empty" },
      },
      character: {
        accent: { id: "accent", name: "Accent", color: "#ff0000" },
        spare: { id: "spare", name: "Spare" },
      },
    },
    stories: {
      main: {
        id: "main",
        paragraphs: [
          {
            id: "main-1",
            styleId: "body",
            runs: [{ text: "Hello " }, { text: "world", styleId: "accent" }],
          },
          { id: "main-2", runs: [{ text: "Second paragraph" }] },
        ],
      },
      side: { id: "side", paragraphs: [{ id: "side-1", runs: [{ text: "Sidebar" }] }] },
      blank: { id: "blank", paragraphs: [] },
    },
    pages: [
      {
        id: "page-1",
        objects: [
          textFrame("frame-main", "main", 0),
          textFrame("frame-side", "side", 100),
          {
            id: "group-1",
            type: "group",
            x: 0,
            y: 200,
            width: 100,
            height: 100,
            children: [textFrame("frame-nested", "main", 0)],
          },
        ],
      },
    ],
  });
}

function textFrame(id: string, storyId: string, y: number): PageObject {
  return { id, type: "text", x: 0, y, width: 100, height: 80, storyId } as PageObject;
}

function objects(doc: Document, ...ids: string[]): PageObject[] {
  const page = doc.pages[0]!;
  return page.objects.filter((object) => ids.includes(object.id));
}

function paragraphStyleIds(doc: Document, storyId: string): (string | undefined)[] {
  return doc.stories[storyId]!.paragraphs.map((paragraph) => paragraph.styleId);
}

describe("style list", () => {
  it("lists paragraph styles before character styles, each sorted by name", () => {
    const doc = buildDocument();
    expect(namedStyles(doc, "paragraph").map((style) => style.name)).toEqual([
      "Body",
      "Empty",
      "Heading",
    ]);
    expect(namedStyles(doc, "character").map((style) => style.name)).toEqual(["Accent", "Spare"]);
    expect(styleEntries(doc).map((style) => `${style.kind}:${style.id}`)).toEqual([
      "paragraph:body",
      "paragraph:empty",
      "paragraph:heading",
      "character:accent",
      "character:spare",
    ]);
  });

  it("counts every reference DeleteStyle would refuse on", () => {
    const doc = buildDocument();
    expect(styleReferenceCount(doc, "paragraph", "body")).toBe(1);
    expect(styleReferenceCount(doc, "paragraph", "heading")).toBe(0);
    expect(styleReferenceCount(doc, "character", "accent")).toBe(2);
    expect(styleReferenceCount(doc, "character", "spare")).toBe(0);
  });

  it("agrees with the engine in both directions: refused while used, allowed once unused", () => {
    const doc = buildDocument();
    const store = new DocumentStore({ initialDocument: doc, now: () => 0 });

    expect(styleReferenceCount(doc, "character", "accent")).toBeGreaterThan(0);
    expect(() => store.execute(deleteStyleCommand("character", "accent"))).toThrowError(
      CommandError,
    );
    expect(store.getDocument().styles.character.accent).toBeDefined();

    // Clear the paragraph-style link; the run still holds it, so it is still refused.
    store.execute({
      type: "SetParagraphStyleCharacterStyle",
      paragraphStyleId: "heading",
      characterStyleId: null,
    });
    expect(styleReferenceCount(store.getDocument(), "character", "accent")).toBe(1);
    expect(() => store.execute(deleteStyleCommand("character", "accent"))).toThrowError(
      CommandError,
    );

    // An unreferenced style deletes cleanly, and undo restores the key.
    expect(styleReferenceCount(store.getDocument(), "character", "spare")).toBe(0);
    store.execute(deleteStyleCommand("character", "spare"));
    expect(store.getDocument().styles.character.spare).toBeUndefined();
    store.undo();
    expect(store.getDocument().styles.character.spare).toEqual({
      id: "spare",
      name: "Spare",
    });
  });
});

describe("style ids and names", () => {
  it("slugs a display name and keeps the slug free across both maps", () => {
    const doc = buildDocument();
    expect(styleIdFor(doc, "paragraph", "Pull Quote")).toBe("pull-quote");
    expect(styleIdFor(doc, "paragraph", "Body")).toBe("body-2");
    expect(styleIdFor(doc, "character", "Accent")).toBe("accent-2");
    // The slug is a shared namespace, so a paragraph style cannot take a character style's id.
    expect(styleIdFor(doc, "paragraph", "Spare")).toBe("spare-2");
    expect(styleIdFor(doc, "paragraph", "***")).toBe("style");
  });

  it("builds CreateStyle with a trimmed name and a fresh id", () => {
    const doc = buildDocument();
    expect(createStyleCommand(doc, "character", "  Callout  ")).toEqual({
      type: "CreateStyle",
      styleKind: "character",
      style: { id: "callout", name: "Callout" },
    });
    expect(createStyleCommand(doc, "paragraph", "   ")).toBeNull();
  });

  /**
   * Issue #178 acceptance 1: a style created from the selection carries the resolved formatting the
   * user sees, in one `CreateStyle`. Seeding goes through `selectionStyleValues`
   * (`resolveRunStyle` + the layout resolver), so the test asserts the values the cascade produced
   * for `main-1` — body at 11 pt, everything else at the engine defaults — rather than defaults
   * guessed here.
   */
  describe("created from the selection (#178)", () => {
    const characterSeed = {
      fontFamily: "Inter",
      fontSizePt: 11,
      fontWeight: 400,
      italic: false,
      underline: false,
      letterSpacingPt: 0,
      textTransform: "none",
      color: "#000000",
    } as const;

    it("seeds a character style with the resolved character fields", () => {
      const doc = buildDocument();
      const scopes = selectionScopes(doc, objects(doc, "frame-main"), null);
      expect(createStyleCommand(doc, "character", "Callout", scopes)).toEqual({
        type: "CreateStyle",
        styleKind: "character",
        style: { id: "callout", name: "Callout", ...characterSeed },
      });
    });

    it("seeds a paragraph style with character fields and the resolved paragraph geometry", () => {
      const doc = buildDocument();
      const scopes = selectionScopes(doc, objects(doc, "frame-main"), null);
      expect(createStyleCommand(doc, "paragraph", "Lead", scopes)).toEqual({
        type: "CreateStyle",
        styleKind: "paragraph",
        style: {
          id: "lead",
          name: "Lead",
          ...characterSeed,
          align: "left",
          lineHeight: 1.2,
          spaceBeforePt: 0,
          spaceAfterPt: 0,
        },
      });
    });

    it("keeps the plain id/name form when there is nothing to seed from", () => {
      const doc = buildDocument();
      expect(createStyleCommand(doc, "paragraph", "Lead", [])).toEqual({
        type: "CreateStyle",
        styleKind: "paragraph",
        style: { id: "lead", name: "Lead" },
      });
    });

    it("is one undoable CreateStyle and undo restores the document exactly", () => {
      const doc = buildDocument();
      const store = new DocumentStore({ initialDocument: doc, now: () => 0 });
      const before = JSON.stringify(store.getDocument());
      const scopes = selectionScopes(store.getDocument(), objects(doc, "frame-main"), null);

      const command = createStyleCommand(store.getDocument(), "paragraph", "From text", scopes);
      expect(command).not.toBeNull();
      store.execute(command!);
      expect(store.getDocument().styles.paragraph["from-text"]).toEqual({
        id: "from-text",
        name: "From text",
        ...characterSeed,
        align: "left",
        lineHeight: 1.2,
        spaceBeforePt: 0,
        spaceAfterPt: 0,
      });

      store.undo();
      expect(JSON.stringify(store.getDocument())).toBe(before);
      expect(store.canUndo).toBe(false);
    });

    it("captures the selection's look: applying the created style reproduces it, undo included", () => {
      const store = new DocumentStore({ initialDocument: buildDocument(), now: () => 0 });
      const scopes = selectionScopes(
        store.getDocument(),
        objects(store.getDocument(), "frame-main"),
        null,
      );
      const create = createStyleCommand(store.getDocument(), "character", "Body look", scopes);
      store.execute(create!);

      const sideScopes = selectionScopes(
        store.getDocument(),
        objects(store.getDocument(), "frame-side"),
        null,
      );
      const applied = applyStyleCommands(store.getDocument(), "character", "body-look", sideScopes);
      expect(applied).toHaveLength(1);
      for (const command of applied) store.execute(command);

      const after = store.getDocument();
      // Nothing was copied into the run: applying a named style only writes the reference.
      expect(after.stories.side!.paragraphs[0]!.runs[0]).toEqual({
        text: "Sidebar",
        styleId: "body-look",
      });
      const sideParagraph = after.stories.side!.paragraphs[0]!;
      const resolved = resolveRunStyle(after, sideParagraph, sideParagraph.runs[0]!);
      expect({
        fontFamily: resolved.fontFamily,
        fontSizePt: resolved.fontSizePt,
        fontWeight: resolved.fontWeight,
        color: resolved.color,
      }).toEqual({ fontFamily: "Inter", fontSizePt: 11, fontWeight: 400, color: "#000000" });

      // Undo walks the apply and then the create back, byte-for-byte.
      for (let step = 0; step < 2; step += 1) store.undo();
      expect(JSON.stringify(store.getDocument())).toBe(JSON.stringify(buildDocument()));
    });

    it("edits the created style through UpdateNamedStyle without rewriting its users' runs", () => {
      const store = new DocumentStore({ initialDocument: buildDocument(), now: () => 0 });
      const scopes = selectionScopes(
        store.getDocument(),
        objects(store.getDocument(), "frame-main"),
        null,
      );
      store.execute(createStyleCommand(store.getDocument(), "character", "Body look", scopes)!);

      const sideScopes = selectionScopes(
        store.getDocument(),
        objects(store.getDocument(), "frame-side"),
        null,
      );
      for (const command of applyStyleCommands(
        store.getDocument(),
        "character",
        "body-look",
        sideScopes,
      )) {
        store.execute(command);
      }

      const runsBefore = JSON.stringify(store.getDocument().stories.side!.paragraphs[0]!.runs);
      const update = styleFieldCommand(
        store.getDocument(),
        "character",
        "body-look",
        "fontSizePt",
        18,
      );
      expect(update).toEqual({
        type: "UpdateNamedStyle",
        styleKind: "character",
        styleId: "body-look",
        style: { fontSizePt: 18 },
      });
      store.execute(update!);

      const after = store.getDocument();
      // The style edit repaints every user through the cascade; no run object was rewritten.
      expect(JSON.stringify(after.stories.side!.paragraphs[0]!.runs)).toBe(runsBefore);
      const paragraph = after.stories.side!.paragraphs[0]!;
      expect(resolveRunStyle(after, paragraph, paragraph.runs[0]!).fontSizePt).toBe(18);

      store.undo();
      expect(JSON.stringify(store.getDocument().stories.side!.paragraphs[0]!.runs)).toBe(
        runsBefore,
      );
      expect(
        resolveRunStyle(
          store.getDocument(),
          store.getDocument().stories.side!.paragraphs[0]!,
          store.getDocument().stories.side!.paragraphs[0]!.runs[0]!,
        ).fontSizePt,
      ).toBe(11);
    });
  });

  it("builds UpdateNamedStyle for a rename, and nothing for a no-op", () => {
    const doc = buildDocument();
    expect(renameStyleCommand(doc, "paragraph", "body", "  Body text ")).toEqual({
      type: "UpdateNamedStyle",
      styleKind: "paragraph",
      styleId: "body",
      style: { name: "Body text" },
    });
    expect(renameStyleCommand(doc, "paragraph", "body", "Body")).toBeNull();
    expect(renameStyleCommand(doc, "paragraph", "body", "  ")).toBeNull();
    expect(renameStyleCommand(doc, "paragraph", "ghost", "Anything")).toBeNull();
  });
});

describe("apply target", () => {
  it("covers every paragraph of each selected frame's story once, nested frames included", () => {
    const doc = buildDocument();
    const scopes = selectionScopes(doc, objects(doc, "frame-main", "frame-side", "group-1"), null);
    expect(scopes).toEqual([
      { storyId: "main", paragraphIds: ["main-1", "main-2"] },
      { storyId: "side", paragraphIds: ["side-1"] },
    ]);
    expect(scopeParagraphCount(scopes)).toBe(3);
    expect(scopeSummary(scopes)).toBe("3 paragraphs in 2 stories");
  });

  it("ignores a story with no paragraphs and an empty selection", () => {
    const doc = buildDocument();
    expect(selectionScopes(doc, objects(doc, "frame-nested", "group-1"), null)).toEqual([
      { storyId: "main", paragraphIds: ["main-1", "main-2"] },
    ]);
    expect(selectionScopes(doc, [], null)).toEqual([]);
    expect(scopeSummary([])).toBeNull();
  });

  it("narrows to the caret's paragraph while a text frame is being edited", () => {
    const doc = buildDocument();
    const scopes = selectionScopes(doc, objects(doc, "frame-main"), {
      storyId: "main",
      paragraphIndex: 1,
    });
    expect(scopes).toEqual([{ storyId: "main", paragraphIds: ["main-2"] }]);
    expect(scopeSummary(scopes)).toBe("1 paragraph");
    expect(selectionScopes(doc, [], { storyId: "main", paragraphIndex: 9 })).toEqual([]);
  });

  it("emits one ApplyNamedStyle per story and refuses a style that is gone", () => {
    const doc = buildDocument();
    const scopes = selectionScopes(doc, objects(doc, "frame-main", "frame-side"), null);
    expect(applyStyleCommands(doc, "paragraph", "heading", scopes)).toEqual([
      {
        type: "ApplyNamedStyle",
        styleKind: "paragraph",
        storyId: "main",
        paragraphIds: ["main-1", "main-2"],
        styleId: "heading",
      },
      {
        type: "ApplyNamedStyle",
        styleKind: "paragraph",
        storyId: "side",
        paragraphIds: ["side-1"],
        styleId: "heading",
      },
    ]);
    expect(applyStyleCommands(doc, "paragraph", "ghost", scopes)).toEqual([]);
    expect(applyStyleCommands(doc, "character", "accent", [])).toEqual([]);
  });

  it("reports the style applied to every target, or null when mixed or unstyled", () => {
    const doc = buildDocument();
    const all = selectionScopes(doc, objects(doc, "frame-side"), null);
    expect(appliedStyleId(doc, "character", all)).toBeNull();

    const applied = applyStyleCommands(doc, "character", "accent", all);
    const store = new DocumentStore({ initialDocument: doc, now: () => 0 });
    for (const command of applied) store.execute(command);
    const after = store.getDocument();
    expect(appliedStyleId(after, "character", all)).toBe("accent");

    // The mixed case: one of `main`'s two paragraphs carries `body`, the other has no style.
    const mainScopes = selectionScopes(after, objects(after, "frame-main"), null);
    expect(appliedStyleId(after, "paragraph", mainScopes)).toBeNull();
  });
});

describe("undo through the panel's commands", () => {
  beforeEach(() => {
    resetEditingForTests();
    useDocumentStore.getState().setDocument(buildDocument());
  });

  it("applies a paragraph style to a selected frame and undo restores the original styles", () => {
    const store = useDocumentStore.getState();
    const doc = store.document;
    const scopes = selectionScopes(doc, objects(doc, "frame-main", "group-1"), null);

    for (const command of applyStyleCommands(doc, "paragraph", "heading", scopes)) {
      useDocumentStore.getState().executeCommand(command);
    }
    expect(paragraphStyleIds(useDocumentStore.getState().document, "main")).toEqual([
      "heading",
      "heading",
    ]);
    expect(useDocumentStore.getState().canUndo).toBe(true);

    useDocumentStore.getState().undo();
    expect(paragraphStyleIds(useDocumentStore.getState().document, "main")).toEqual([
      "body",
      undefined,
    ]);
  });

  it("creates, renames and deletes through the store, each undoable", () => {
    const base = useDocumentStore.getState().document;
    const create = createStyleCommand(base, "character", "Callout");
    expect(create).not.toBeNull();
    useDocumentStore.getState().executeCommand(create!);

    const created = useDocumentStore.getState().document;
    expect(created.styles.character.callout).toEqual({ id: "callout", name: "Callout" });
    expect(namedStyles(created, "character").map((style) => style.id)).toContain("callout");

    const rename = renameStyleCommand(created, "character", "callout", "Callout strong");
    expect(rename).not.toBeNull();
    useDocumentStore.getState().executeCommand(rename!);
    expect(useDocumentStore.getState().document.styles.character.callout).toEqual({
      id: "callout",
      name: "Callout strong",
    });

    const renamed = useDocumentStore.getState().document;
    expect(styleReferenceCount(renamed, "character", "callout")).toBe(0);
    useDocumentStore.getState().executeCommand(deleteStyleCommand("character", "callout"));
    expect(useDocumentStore.getState().document.styles.character.callout).toBeUndefined();

    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().document.styles.character.callout).toEqual({
      id: "callout",
      name: "Callout strong",
    });
    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().document.styles.character.callout).toEqual({
      id: "callout",
      name: "Callout",
    });
    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().document.styles.character.callout).toBeUndefined();
    expect(useDocumentStore.getState().canUndo).toBe(false);
  });
});

/**
 * Issue #192 fixture: `body` carries paragraph geometry and links the `accent` character style,
 * whose font size outranks `body`'s own 11 pt — so a preview that re-derived precedence would
 * show 11 and fail. `title` sets character fields directly, and `quiet` is an unlinkable spare.
 */
function buildCascadeDocument(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "cascade-doc",
    title: "Cascade",
    pageSetup: {
      widthPt: 400,
      heightPt: 400,
      margins: { top: 20, bottom: 20, inside: 20, outside: 20 },
    },
    styles: {
      paragraph: {
        body: {
          id: "body",
          name: "Body",
          fontSizePt: 11,
          characterStyleId: "accent",
          align: "center",
          lineHeight: 1.5,
          spaceBeforePt: 6,
          spaceAfterPt: 3,
        },
        title: {
          id: "title",
          name: "Title",
          fontFamily: "Merriweather",
          fontWeight: 700,
          fontSizePt: 24,
          color: "#112233",
        },
      },
      character: {
        accent: { id: "accent", name: "Accent", fontSizePt: 9, color: "#ff0000", italic: true },
        quiet: { id: "quiet", name: "Quiet", underline: true },
      },
    },
    stories: {
      main: {
        id: "main",
        paragraphs: [
          { id: "main-1", styleId: "body", runs: [{ text: "Hello" }] },
          { id: "main-2", styleId: "title", runs: [{ text: "World" }] },
        ],
      },
    },
    pages: [
      { id: "page-1", objects: [textFrame("frame-main", "main", 0)] },
      { id: "page-2", objects: [textFrame("frame-main-2", "main", 0)] },
    ],
  });
}

/** `count` paragraph styles plus one character style — the 10+ styles the picker must stay short on. */
function buildManyStylesDocument(count: number): Document {
  const paragraph: Record<string, unknown> = {};
  for (let index = 1; index <= count; index += 1) {
    const id = `style-${index}`;
    paragraph[id] = {
      id,
      name: `Style ${String(index).padStart(2, "0")}`,
      fontFamily: index === 2 ? "Merriweather" : "Inter",
      fontSizePt: 10 + index,
      fontWeight: index % 2 === 0 ? 700 : 400,
      color: index % 2 === 0 ? "#112233" : "#445566",
    };
  }
  return parseDocument({
    schemaVersion: 1,
    id: "many-styles",
    title: "Many styles",
    pageSetup: {
      widthPt: 400,
      heightPt: 400,
      margins: { top: 20, bottom: 20, inside: 20, outside: 20 },
    },
    styles: { paragraph, character: { soft: { id: "soft", name: "Soft", italic: true } } },
    stories: { main: { id: "main", paragraphs: [{ id: "main-1", runs: [{ text: "Hi" }] }] } },
    pages: [{ id: "page-1", objects: [textFrame("frame-main", "main", 0)] }],
  });
}

describe("style previews resolve through the cascade (#192)", () => {
  it("previews a paragraph style with the linked character style stronger than its own fields", () => {
    const doc = buildCascadeDocument();
    // `body` sets 11 pt and Inter; `accent` sets 9 pt, red and italic, and beats it field by field.
    expect(stylePreview(doc, "paragraph", "body")).toEqual({
      fontFamily: "Inter",
      fontSizePt: 9,
      fontWeight: 400,
      italic: true,
      underline: false,
      letterSpacingPt: 0,
      textTransform: "none",
      color: "#ff0000",
    });
    // Direct fields on the paragraph style itself are the whole story for `title`.
    expect(stylePreview(doc, "paragraph", "title")).toEqual({
      fontFamily: "Merriweather",
      fontSizePt: 24,
      fontWeight: 700,
      italic: false,
      underline: false,
      letterSpacingPt: 0,
      textTransform: "none",
      color: "#112233",
    });
    // A character style previews with nothing else in play.
    expect(stylePreview(doc, "character", "quiet")?.underline).toBe(true);
    expect(stylePreview(doc, "character", "quiet")?.fontSizePt).toBe(12);
    expect(stylePreview(doc, "paragraph", "ghost")).toBeNull();
    expect(stylePreview(doc, "character", "ghost")).toBeNull();
  });

  it("seeds the editor with cascade values and layout-resolved paragraph geometry", () => {
    const doc = buildCascadeDocument();
    expect(styleEditorValues(doc, "paragraph", "body")).toEqual({
      fontFamily: "Inter",
      fontSizePt: 9,
      fontWeight: 400,
      italic: true,
      underline: false,
      letterSpacingPt: 0,
      textTransform: "none",
      color: "#ff0000",
      align: "center",
      lineHeight: 1.5,
      spaceBeforePt: 6,
      spaceAfterPt: 3,
      characterStyleId: "accent",
    });
    // A character style has no paragraph geometry of its own; the defaults stand in.
    expect(styleEditorValues(doc, "character", "accent")).toEqual({
      fontFamily: "Inter",
      fontSizePt: 9,
      fontWeight: 400,
      italic: true,
      underline: false,
      letterSpacingPt: 0,
      textTransform: "none",
      color: "#ff0000",
      align: "left",
      lineHeight: 1.2,
      spaceBeforePt: 0,
      spaceAfterPt: 0,
      characterStyleId: null,
    });
    expect(styleEditorValues(doc, "paragraph", "ghost")).toBeNull();
  });
});

describe("style editor commands (#192)", () => {
  it("sends only the fields that changed, and nothing for an untouched form", () => {
    const doc = buildCascadeDocument();
    const baseline = styleEditorValues(doc, "paragraph", "body")!;

    expect(updateStyleCommand(doc, "paragraph", "body", { ...baseline, fontSizePt: 14 })).toEqual({
      type: "UpdateNamedStyle",
      styleKind: "paragraph",
      styleId: "body",
      style: { fontSizePt: 14 },
    });
    expect(
      updateStyleCommand(doc, "paragraph", "body", {
        ...baseline,
        fontFamily: "Lora",
        fontWeight: 700,
        align: "right",
        lineHeight: 2,
        spaceBeforePt: 11,
        spaceAfterPt: 0,
      }),
    ).toEqual({
      type: "UpdateNamedStyle",
      styleKind: "paragraph",
      styleId: "body",
      style: {
        fontFamily: "Lora",
        fontWeight: 700,
        align: "right",
        lineHeight: 2,
        spaceBeforePt: 11,
        spaceAfterPt: 0,
      },
    });
    // Submitting the seed values unchanged is a no-op, not a phantom undo entry.
    expect(updateStyleCommand(doc, "paragraph", "body", baseline)).toBeNull();
    // A character style owns no paragraph geometry, so a geometry-only change is a no-op.
    const character = styleEditorValues(doc, "character", "accent")!;
    expect(
      updateStyleCommand(doc, "character", "accent", { ...character, lineHeight: 3 }),
    ).toBeNull();
    expect(
      updateStyleCommand(doc, "character", "accent", { ...character, underline: true }),
    ).toEqual({
      type: "UpdateNamedStyle",
      styleKind: "character",
      styleId: "accent",
      style: { underline: true },
    });
    expect(updateStyleCommand(doc, "paragraph", "ghost", baseline)).toBeNull();
  });

  it("commits one single-field UpdateNamedStyle per edit, and undo removes only that edit", () => {
    const doc = buildCascadeDocument();
    const baseline = styleEditorValues(doc, "paragraph", "body")!;

    expect(styleFieldCommand(doc, "paragraph", "body", "fontSizePt", 14)).toEqual({
      type: "UpdateNamedStyle",
      styleKind: "paragraph",
      styleId: "body",
      style: { fontSizePt: 14 },
    });
    expect(styleFieldCommand(doc, "paragraph", "body", "fontWeight", 700)).toEqual({
      type: "UpdateNamedStyle",
      styleKind: "paragraph",
      styleId: "body",
      style: { fontWeight: 700 },
    });
    // A character style owns no paragraph geometry, and an unchanged or invalid value is a no-op.
    expect(styleFieldCommand(doc, "character", "accent", "align", "right")).toBeNull();
    expect(
      styleFieldCommand(doc, "paragraph", "body", "fontSizePt", baseline.fontSizePt),
    ).toBeNull();
    expect(styleFieldCommand(doc, "paragraph", "body", "fontSizePt", 0)).toBeNull();
    expect(styleFieldCommand(doc, "paragraph", "body", "color", "red")).toBeNull();
    expect(styleFieldCommand(doc, "paragraph", "ghost", "fontSizePt", 14)).toBeNull();
    expect(styleFieldCommand(doc, "character", "accent", "underline", true)).toEqual({
      type: "UpdateNamedStyle",
      styleKind: "character",
      styleId: "accent",
      style: { underline: true },
    });

    // Two edits are two distinct single-field commands (the engine's own undo granularity for
    // consecutive style commands is pinned by the core command tests, not here).
    expect(styleFieldCommand(doc, "paragraph", "body", "lineHeight", 1.8)).not.toEqual(
      styleFieldCommand(doc, "paragraph", "body", "fontSizePt", 14),
    );
  });

  it("refuses out-of-schema values instead of dispatching a command the engine throws on", () => {
    const doc = buildCascadeDocument();
    const baseline = styleEditorValues(doc, "paragraph", "body")!;
    expect(styleEditorIssue(baseline)).toBeNull();
    expect(styleEditorIssue({ ...baseline, fontSizePt: 0 })).toMatch(/Font size/);
    expect(styleEditorIssue({ ...baseline, fontSizePt: Number.NaN })).toMatch(/Font size/);
    expect(styleEditorIssue({ ...baseline, lineHeight: 0 })).toMatch(/Line height/);
    expect(styleEditorIssue({ ...baseline, spaceBeforePt: -1 })).toMatch(/Spacing before/);
    expect(styleEditorIssue({ ...baseline, spaceAfterPt: Number.NaN })).toMatch(/Spacing after/);
    expect(styleEditorIssue({ ...baseline, color: "red" })).toMatch(/Colour/);
    expect(styleEditorIssue({ ...baseline, fontFamily: " " })).toMatch(/font family/);

    expect(updateStyleCommand(doc, "paragraph", "body", { ...baseline, color: "red" })).toBeNull();
    expect(updateStyleCommand(doc, "paragraph", "body", { ...baseline, fontSizePt: 0 })).toBeNull();
  });

  it("links through UpdateNamedStyle and unlinks through SetParagraphStyleCharacterStyle", () => {
    const doc = buildCascadeDocument();
    expect(characterStyleLinkCommand(doc, "body", "accent")).toBeNull();
    expect(characterStyleLinkCommand(doc, "body", "quiet")).toEqual({
      type: "UpdateNamedStyle",
      styleKind: "paragraph",
      styleId: "body",
      style: { characterStyleId: "quiet" },
    });
    expect(characterStyleLinkCommand(doc, "body", null)).toEqual({
      type: "SetParagraphStyleCharacterStyle",
      paragraphStyleId: "body",
      characterStyleId: null,
    });
    expect(characterStyleLinkCommand(doc, "body", "ghost")).toBeNull();
    expect(characterStyleLinkCommand(doc, "ghost", "accent")).toBeNull();
  });

  it("captures the selection's effective formatting for Update from selection", () => {
    const doc = buildCascadeDocument();
    const scopes = selectionScopes(doc, objects(doc, "frame-main"), null);
    expect(selectionStyleValues(doc, scopes)).toEqual({
      fontFamily: "Inter",
      fontSizePt: 9,
      fontWeight: 400,
      italic: true,
      underline: false,
      letterSpacingPt: 0,
      textTransform: "none",
      color: "#ff0000",
      align: "center",
      lineHeight: 1.5,
      spaceBeforePt: 6,
      spaceAfterPt: 3,
      characterStyleId: null,
    });
    expect(selectionStyleValues(doc, [])).toBeNull();
  });

  it("starts the picker on the selection's style and survives a deleted preference", () => {
    const doc = buildCascadeDocument();
    const scopes = selectionScopes(doc, objects(doc, "frame-main"), null);
    // Selection is on `body` (main-1), so that is the picker's style.
    expect(initialPickerStyle(doc, scopes)).toEqual({ kind: "paragraph", styleId: "body" });
    expect(initialPickerStyle(doc, [])).toEqual({ kind: "paragraph", styleId: "body" });
    expect(pickerSelection(doc, { kind: "paragraph", styleId: "title" }, scopes)).toEqual({
      kind: "paragraph",
      styleId: "title",
    });
    expect(pickerSelection(doc, { kind: "paragraph", styleId: "gone" }, scopes)).toEqual({
      kind: "paragraph",
      styleId: "body",
    });
    // Progressively unstyled text falls back to the first style by name.
    expect(initialPickerStyle(buildManyStylesDocument(12), [])).toEqual({
      kind: "paragraph",
      styleId: "style-1",
    });
  });
});

describe("style editor edits reach every linked run and undo restores byte-for-byte (#192)", () => {
  beforeEach(() => {
    resetEditingForTests();
    useDocumentStore.getState().setDocument(buildCascadeDocument());
  });

  it("changes Body's font family, and every run carrying it reflows through the cascade", () => {
    const before = JSON.stringify(useDocumentStore.getState().document);
    const doc = useDocumentStore.getState().document;
    const values = styleEditorValues(doc, "paragraph", "body")!;
    // Family is deliberately the field under test: Body also links the `accent` character style,
    // which sets its own size (9 pt) and colour and therefore wins those layers of the cascade.
    // Editing Body's size would leave the run at 9 pt - that is the resolver's documented order,
    // not a panel bug - so a field `accent` does not define is what proves the edit reaches the run.
    const command = updateStyleCommand(doc, "paragraph", "body", {
      ...values,
      fontFamily: "Merriweather",
    });
    expect(command).not.toBeNull();
    useDocumentStore.getState().executeCommand(command!);

    const after = useDocumentStore.getState().document;
    expect(after.styles.paragraph.body?.fontFamily).toBe("Merriweather");
    // Every page's frame shares story `main`, so the cascade resolves the new family for Body's run.
    for (const page of after.pages) {
      expect(page.objects.some((object) => object.type === "text")).toBe(true);
    }
    const paragraph = after.stories.main!.paragraphs.find(
      (candidate) => candidate.id === "main-1",
    )!;
    for (const run of paragraph.runs) {
      expect(resolveRunStyle(after, paragraph, run).fontFamily).toBe("Merriweather");
      // The linked character style still owns the size, exactly as before the edit.
      expect(resolveRunStyle(after, paragraph, run).fontSizePt).toBe(9);
    }

    useDocumentStore.getState().undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
  });

  it("edits the linked character style and every paragraph pointing at it follows", () => {
    const before = JSON.stringify(useDocumentStore.getState().document);
    const doc = useDocumentStore.getState().document;
    const values = styleEditorValues(doc, "character", "accent")!;
    expect(values.color).toBe("#ff0000");
    // `accent` is layer 3 of Body's cascade, so editing it recolours Body's text while Body's own
    // 11 pt remains weaker than accent's 9 pt — the uniform per-field order, not per-layer.
    const command = updateStyleCommand(doc, "character", "accent", {
      ...values,
      color: "#00ff00",
      fontWeight: 700,
    });
    useDocumentStore.getState().executeCommand(command!);

    const after = useDocumentStore.getState().document;
    const paragraph = after.stories.main!.paragraphs.find(
      (candidate) => candidate.id === "main-1",
    )!;
    expect(resolveRunStyle(after, paragraph, paragraph.runs[0]!).color).toBe("#00ff00");
    expect(resolveRunStyle(after, paragraph, paragraph.runs[0]!).fontWeight).toBe(700);
    expect(resolveRunStyle(after, paragraph, paragraph.runs[0]!).fontSizePt).toBe(9);

    useDocumentStore.getState().undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
  });

  it("links a character style through UpdateNamedStyle and unlinking undoes to the key's absence", () => {
    const before = JSON.stringify(useDocumentStore.getState().document);
    const doc = useDocumentStore.getState().document;
    const link = characterStyleLinkCommand(doc, "title", "quiet");
    expect(link).not.toBeNull();
    useDocumentStore.getState().executeCommand(link!);
    expect(useDocumentStore.getState().document.styles.paragraph.title?.characterStyleId).toBe(
      "quiet",
    );

    const linked = useDocumentStore.getState().document;
    const unlink = characterStyleLinkCommand(linked, "title", null);
    useDocumentStore.getState().executeCommand(unlink!);
    expect("characterStyleId" in useDocumentStore.getState().document.styles.paragraph.title!).toBe(
      false,
    );

    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().document.styles.paragraph.title?.characterStyleId).toBe(
      "quiet",
    );
    useDocumentStore.getState().undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);
  });
});

describe("collapsed picker markup (#192)", () => {
  const doc = buildManyStylesDocument(12);
  const markup = () =>
    renderToStaticMarkup(
      createElement(StylesPanelView, {
        document: doc,
        selectedObjectIds: [],
        activePageIndex: 0,
        masterEditId: null,
        textEdit: null,
        executeCommand: () => {},
      }),
    );

  it("renders one single-line picker with 12 previewed options, not 12 multi-line cards", () => {
    const rendered = markup();

    expect(rendered).toContain('data-testid="style-picker"');
    expect(rendered).toContain('data-testid="style-picker-trigger"');
    expect(rendered).toContain('data-testid="style-picker-menu"');
    expect(rendered).toContain('data-testid="style-edit-open"');
    // The old panel's per-style rows are gone: no <li> grid of Apply/Rename/Delete anywhere.
    expect(rendered).not.toContain("style-row");
    expect(rendered.match(/data-testid="style-picker-option"/g)?.length).toBe(12);
    // Every option carries its real family/weight/color as inline CSS (the listbox is a real
    // list of styled buttons, not a native <option> popup Chromium paints in the system font).
    expect(rendered).toContain('role="listbox"');
    expect(rendered).toContain("font-family:Merriweather");
    expect(rendered).toContain("font-weight:700");
    // The style's ink is a swatch dot, not the label's own colour (#462): the preview chip keeps a
    // contrast-derived ink on a fixed neutral paper, so it reads in both themes.
    expect(rendered).toContain("background-color:#112233");
    // Closed: the option list is mounted but hidden, so the collapsed panel stays one row.
    expect(rendered).toMatch(/data-testid="style-picker-menu"[^>]*hidden=""/);
    // The drawer is closed, so no editor form is in the collapsed markup.
    expect(rendered).not.toContain('data-testid="style-editor"');
  });

  it("keeps Character styles behind a collapsed secondary disclosure", () => {
    const rendered = markup();
    expect(rendered).toContain('data-testid="character-styles-toggle"');
    expect(rendered).toContain('aria-expanded="false"');
    expect(rendered).not.toContain('data-testid="style-character-list"');
    expect(rendered).not.toContain('data-testid="style-character-picker-trigger"');
  });

  it("stays one row for the 11-style newsletter: one trigger, one Edit button, closed menu", () => {
    // The structural half of criterion (a): a real template with 11 named styles (6 paragraph,
    // 5 character) must still render a single collapsed picker, so the panel cannot grow one row
    // per style. The pixel half — the `style-picker` bounding box being <= 80 px tall — needs a
    // real browser and is asserted by tests/e2e/style-edit.spec.ts in the Playwright lane.
    const newsletter = renderToStaticMarkup(
      createElement(StylesPanelView, {
        document: parseDocument(buildNewsletter()),
        selectedObjectIds: [],
        activePageIndex: 0,
        masterEditId: null,
        textEdit: null,
        executeCommand: () => {},
      }),
    );

    const count = (needle: string) => newsletter.split(needle).length - 1;
    expect(count('data-testid="style-picker"')).toBe(1);
    expect(count('data-testid="style-picker-trigger"')).toBe(1);
    expect(count('data-testid="style-edit-open"')).toBe(1);
    // Closed: the paragraph-style menu is mounted but `hidden`, and holds all six paragraph styles.
    expect(newsletter).toMatch(/data-testid="style-picker-menu"[^>]*hidden=""/);
    expect(count('data-testid="style-picker-option"')).toBe(6);
    // The five character styles are a separate list behind the collapsed disclosure, so the
    // collapsed row cannot show them until the user opens it.
    expect(newsletter).toContain('data-testid="character-styles-toggle"');
    expect(newsletter).not.toContain('data-testid="style-character-list"');
    expect(newsletter).not.toContain('data-testid="style-character-picker-trigger"');
  });
});

describe("empty state contrast (#185)", () => {
  /** A document with no named styles: the only body the panel has is the empty state + create row. */
  const emptyStylesDocument = () =>
    parseDocument({
      schemaVersion: 1,
      id: "empty-styles",
      title: "No styles",
      pageSetup: {
        widthPt: 400,
        heightPt: 400,
        margins: { top: 20, bottom: 20, inside: 20, outside: 20 },
      },
      stories: {},
      pages: [{ id: "page-1", objects: [] }],
    });

  const emptyMarkup = () =>
    renderToStaticMarkup(
      createElement(StylesPanelView, {
        document: emptyStylesDocument(),
        selectedObjectIds: [],
        activePageIndex: 0,
        masterEditId: null,
        textEdit: null,
        executeCommand: () => {},
      }),
    );

  it("paints the empty state with neutral-400, not the disabled-only neutral-600", () => {
    const rendered = emptyMarkup();
    const match = /<p data-testid="style-none"[^>]*class="([^"]*)"/.exec(rendered);

    expect(match, "the panel has no empty state to measure").not.toBeNull();
    const classes = match![1]!;
    // docs/ACCESSIBILITY.md E1 restricts neutral-600 to disabled controls; this text is active.
    expect(classes).toContain("text-neutral-400");
    expect(classes).not.toContain("text-neutral-600");
  });
});

/**
 * The style preview must be readable in both themes (#462).
 *
 * The old `previewCss` painted the *document* style's ink straight onto the panel button, so a black
 * `#000000` ink sat on the dark chrome (`#171717`, ~1.09:1) and a white ink sat on the light one.
 * The fix paints a fixed neutral swatch and derives the label ink from it, so the assertion is on
 * the contrast ratio the helpers report, not on a class name.
 */
describe("a style preview stays readable in either theme (#462)", () => {
  it("derives a label ink that clears 4.5:1 on the swatch", () => {
    expect(
      contrastRatio(contrastTextOn(PREVIEW_SWATCH_BG), PREVIEW_SWATCH_BG),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("picks the dark label on a light background and the light label on a dark one", () => {
    expect(contrastTextOn("#f5f5f5")).toBe("#111111");
    expect(contrastTextOn("#171717")).toBe("#ffffff");
    // The two chrome colours the panel actually uses must both be readable against their label.
    for (const chrome of ["#f5f5f5", "#171717"]) {
      expect(contrastRatio(contrastTextOn(chrome), chrome)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("renders the trigger label once, on the neutral swatch, not the style's own ink", () => {
    const rendered = renderToStaticMarkup(
      createElement(StylesPanelView, {
        document: parseDocument(buildNewsletter() as never),
        selectedObjectIds: [],
        activePageIndex: 0,
        masterEditId: null,
        textEdit: null,
        executeCommand: () => {},
        brandColors: [],
      } as never),
    );
    const trigger = /data-testid="style-picker-trigger".*?<\/button>/s.exec(rendered)?.[0] ?? "";

    expect(trigger, "the picker has no trigger to measure").not.toBe("");
    // Exactly one size readout: the duplicate `<span>{pt} pt</span>` beside the label is gone.
    expect(trigger.match(/\d+(?:\.\d+)?\s*pt/g) ?? []).toHaveLength(1);

    const preview = /style="([^"]*)"\s+data-testid="style-picker-preview"/.exec(trigger);
    expect(preview, "the label carries no preview style").not.toBeNull();
    expect(preview![1]).toContain(`background-color:${PREVIEW_SWATCH_BG}`);
    expect(preview![1]).toContain(`color:${contrastTextOn(PREVIEW_SWATCH_BG)}`);
  });

  it("links every ps-* template style to its cs-* twin so the preview shows real typography", () => {
    let checked = 0;
    for (const id of TEMPLATE_IDS) {
      const document = createTemplate(id);
      for (const [styleId, style] of Object.entries(document.styles.paragraph)) {
        const twin = styleId.startsWith("ps-") ? `cs-${styleId.slice(3)}` : null;
        if (twin === null) continue;
        if (!(twin in document.styles.character)) continue; // no twin to link — nothing to assert
        expect(
          style.characterStyleId,
          `${String(id)}: ${styleId} must name its character twin`,
        ).toBe(twin);

        // The preview resolves through the cascade, so it must report the twin's typography rather
        // than the default Inter 12 pt black the unlinked style used to fall back to.
        const preview = stylePreview(document, "paragraph", styleId);
        const twinValues = document.styles.character[twin]!;
        if (twinValues.fontSizePt !== undefined) {
          expect(preview?.fontSizePt).toBe(twinValues.fontSizePt);
        }
        if (twinValues.color !== undefined) {
          expect(preview?.color).toBe(twinValues.color);
        }
        checked += 1;
      }
    }
    // Guard the guard: if the pairing disappeared, the loop above would assert nothing.
    expect(checked).toBeGreaterThan(0);
  });
});
