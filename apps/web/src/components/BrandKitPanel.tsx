import type { TextFrameObject } from "@opub/core";
import { BUNDLED_FAMILIES, type FontFaceRef } from "@opub/templates";
import { useEffect, useMemo, useRef, useState } from "react";

import { runFormatCommand } from "../editing/textEdit.js";
import { useAssetStore } from "../io/assetStore.js";
import {
  embeddedFonts,
  fontFamilyInUse,
  readFontAsset,
  type EmbeddedFont,
} from "../io/fontAsset.js";
import { isEyeDropperSupported, pickColorFromScreen } from "../lib/eyedropper.js";
import {
  BUSINESS_INFO_KEYS,
  BUSINESS_INFO_LABELS,
  businessInfoDraft,
  businessInfoDraftMatches,
  businessInfoStore,
  emptyBusinessInfoDraft,
  useBusinessInfoStore,
  type BusinessInfoDraft,
} from "../io/businessInfo.js";
import { businessInfoUpdateCommands } from "../templates/businessInfo.js";
import { MAX_BRAND_COLORS, canTakeBrandFill, useBrandKitStore } from "../state/brandKit.js";
import {
  addSnippetCommand,
  captureSnippet,
  useBrandSnippetStore,
} from "../state/brandKitSnippets.js";
import { useDocumentStore } from "../state/documentStore.js";

const SECTION = "border-b border-neutral-700 px-3 py-2.5";
const SECTION_TITLE = "mb-1.5 text-[10px] font-semibold tracking-wide text-neutral-400 uppercase";
const INPUT =
  "min-w-0 rounded border border-neutral-600 bg-neutral-900 px-1.5 py-1 text-[11px] text-neutral-200";
const BUTTON =
  "rounded border border-neutral-600 px-2 py-1 text-[11px] text-neutral-300 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-600 disabled:hover:bg-transparent";
const ERROR = "mt-1 text-[11px] text-red-400";

/**
 * The weight/style label the embedded-font list shows: `700 italic` → "Bold Italic".
 *
 * Only the two weights and two styles the v1 model stores exist, so this is a total function, and
 * it says what the *registry* will measure with rather than repeating the file name.
 */
function faceLabel(face: Pick<FontFaceRef, "weight" | "style">): string {
  const weight = face.weight >= 700 ? "Bold" : "Regular";
  return face.style === "italic" ? `${weight} Italic` : weight;
}

/** Example copy per field, so the form says what belongs where without a paragraph of help. */
const BUSINESS_INFO_PLACEHOLDERS: Readonly<Record<(typeof BUSINESS_INFO_KEYS)[number], string>> = {
  organization: "Acme Studio",
  tagline: "Handmade goods since 1998",
  address: "123 Main Street, Suite 200",
  phone: "555 010 0000",
  email: "hello@example.com",
  website: "example.com",
};

/**
 * Brand Kit panel (issues #207/#222/#260).
 *
 * A compact popover anchored in the toolbar that edits the local Brand Kit (colours and preferred
 * Heading/Body faces, `state/brandKit.ts`), saves/reuses object snippets
 * (`state/brandKitSnippets.ts`), and edits the local Business Information profile
 * (`io/businessInfo.ts`). It writes nothing to the document directly: inserting a snippet ends in
 * an ordinary undoable `AddObjects` command, and filling a document with the saved profile ends in
 * one `executeBatch` of `UpdateText` commands, so every substituted value is a single undo step.
 *
 * The panel is a dialog only while it is open; `Escape` and a click outside close it, matching the
 * File menu. Errors are inline next to the control that produced them, so a typo never needs a
 * second click to dismiss.
 */
export interface BrandKitPanelProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /**
   * How the panel is presented. `"popover"` (the default) is the toolbar's anchored flyout: it
   * floats over the canvas and closes on Escape or a click outside. `"inline"` is the Studio
   * drawer's Brand destination (#269): the panel is a plain block filling its container, and the
   * outside-click/Escape dismissal is off because there is no popover to dismiss — the drawer's
   * tab owns that interaction.
   */
  readonly variant?: "popover" | "inline";
}

export function BrandKitPanel({ open, onClose, variant = "popover" }: BrandKitPanelProps) {
  const colors = useBrandKitStore((kit) => kit.colors);
  const headingFont = useBrandKitStore((kit) => kit.headingFont);
  const bodyFont = useBrandKitStore((kit) => kit.bodyFont);
  const addColor = useBrandKitStore((kit) => kit.addColor);
  const removeColor = useBrandKitStore((kit) => kit.removeColor);
  const setHeadingFont = useBrandKitStore((kit) => kit.setHeadingFont);
  const setBodyFont = useBrandKitStore((kit) => kit.setBodyFont);

  const snippets = useBrandSnippetStore((state) => state.snippets);
  const snippetsLoading = useBrandSnippetStore((state) => state.loading);
  const snippetError = useBrandSnippetStore((state) => state.error);
  const loadSnippets = useBrandSnippetStore((state) => state.load);
  const saveSnippet = useBrandSnippetStore((state) => state.save);
  const removeSnippet = useBrandSnippetStore((state) => state.remove);

  const savedInfo = useBusinessInfoStore((state) => state.info);
  const saveInfo = useBusinessInfoStore((state) => state.save);
  const clearInfo = useBusinessInfoStore((state) => state.clear);

  const doc = useDocumentStore((state) => state.document);
  const selectedObjectIds = useDocumentStore((state) => state.selectedObjectIds);
  const activePageIndex = useDocumentStore((state) => state.activePageIndex);
  const masterEditId = useDocumentStore((state) => state.masterEditId);
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const executeBatch = useDocumentStore((state) => state.executeBatch);
  const setSelection = useDocumentStore((state) => state.setSelection);
  const setAsset = useAssetStore((state) => state.setAsset);
  const assetBytes = useAssetStore((state) => state.assets);

  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [colorMessage, setColorMessage] = useState<string | null>(null);
  const [fontMessage, setFontMessage] = useState<string | null>(null);
  const [fontImportMessage, setFontImportMessage] = useState<string | null>(null);
  const [fontImporting, setFontImporting] = useState(false);
  const [snippetName, setSnippetName] = useState("");
  const [snippetMessage, setSnippetMessage] = useState<string | null>(null);
  const [infoDraft, setInfoDraft] = useState<BusinessInfoDraft>(() => businessInfoDraft(savedInfo));
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fontFileRef = useRef<HTMLInputElement | null>(null);

  const imported = useMemo(() => embeddedFonts(doc, assetBytes), [doc, assetBytes]);

  useEffect(() => {
    if (!open || variant === "inline") return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose, variant]);

  // Reading IndexedDB on every open (rather than once at import) keeps the list in step with a
  // change made by another tab.
  useEffect(() => {
    if (open) void loadSnippets();
  }, [open, loadSnippets]);

  // The profile lives in `localStorage`: re-read it and reset the form on each open, so a change
  // made in another tab is what the user sees, and a discarded draft never lingers.
  useEffect(() => {
    if (!open) return;
    businessInfoStore.getState().reload();
    setInfoDraft(businessInfoDraft(businessInfoStore.getState().info));
    setInfoMessage(null);
  }, [open]);

  if (!open) return null;

  const surfaceObjects =
    masterEditId !== null
      ? (doc.masterPages[masterEditId]?.objects ?? [])
      : (doc.pages[activePageIndex]?.objects ?? []);
  const selectedObjects = surfaceObjects.filter((object) => selectedObjectIds.includes(object.id));
  const editingMaster = masterEditId !== null;

  const submitColor = () => {
    const result = addColor(draft);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError(null);
    setDraft("");
  };

  const saveSelection = async () => {
    setSnippetMessage(null);
    const name = snippetName.trim() === "" ? `Snippet ${snippets.length + 1}` : snippetName;
    const captured = captureSnippet(doc, selectedObjects, {
      name,
      assetBytes: useAssetStore.getState().assets,
    });
    if (!captured.ok) {
      setSnippetMessage(captured.error);
      return;
    }
    if (!(await saveSnippet(captured.snippet))) {
      setSnippetMessage("Could not save the snippet on this machine.");
      return;
    }
    setSnippetName("");
    setSnippetMessage(`Saved “${captured.snippet.name}”.`);
  };

  const insertSnippet = (snippetId: string) => {
    setSnippetMessage(null);
    const snippet = snippets.find((candidate) => candidate.id === snippetId);
    const page = doc.pages[activePageIndex];
    if (snippet === undefined || page === undefined) return;
    const { command, instance } = addSnippetCommand(snippet, { pageId: page.id });
    // Bytes must exist before the document references the new asset ids, or the canvas would
    // paint a broken image until the next reload.
    for (const [assetId, bytes] of Object.entries(instance.assetBytes)) setAsset(assetId, bytes);
    executeCommand(command);
    setSelection(instance.objects.map((object) => object.id));
  };

  /**
   * Applies a saved brand colour to every selected object that has a fillable interior, as one
   * ordinary `SetObjectStyle` per object — the same typed command the Inspector's fill control
   * issues, so each change lands in undo history and a single undo reverts it. Master-page objects
   * are not restyleable by `SetObjectStyle`, so the action is refused while editing a master.
   */
  const applyColorToSelection = (color: string) => {
    setColorMessage(null);
    if (editingMaster) {
      setColorMessage("Leave master-page editing to apply a brand color.");
      return;
    }
    const page = doc.pages[activePageIndex];
    if (page === undefined) return;
    const targets = selectedObjects.filter((object) => !object.locked && canTakeBrandFill(object));
    if (targets.length === 0) {
      setColorMessage("Select a shape or text frame to apply this color.");
      return;
    }
    for (const object of targets) {
      executeCommand({
        type: "SetObjectStyle",
        pageId: page.id,
        objectId: object.id,
        style: { fillColor: color },
      });
    }
    setColorMessage(
      `Applied ${color} to ${targets.length} object${targets.length === 1 ? "" : "s"}. Undo reverts it.`,
    );
  };

  /**
   * Applies the kit's Heading or Body face to every run of each selected text frame, through the
   * same `UpdateText` command the character panel issues (one per story). Empty selection, a
   * non-text selection and master editing are refused with an inline message instead of a silent
   * no-op.
   */
  const applyFontToSelection = (family: (typeof BUNDLED_FAMILIES)[number], label: string) => {
    setFontMessage(null);
    if (editingMaster) {
      setFontMessage("Leave master-page editing to apply a brand font.");
      return;
    }
    const textFrames = selectedObjects.filter(
      (object): object is TextFrameObject => object.type === "text" && !object.locked,
    );
    if (textFrames.length === 0) {
      setFontMessage("Select a text frame to apply this font.");
      return;
    }
    let applied = 0;
    for (const frame of textFrames) {
      const story = doc.stories[frame.storyId];
      if (story === undefined) continue;
      const command = runFormatCommand(frame.storyId, story.paragraphs, { fontFamily: family });
      if (command === null) continue;
      executeCommand(command);
      applied += 1;
    }
    setFontMessage(
      applied === 0
        ? `Every selected frame already uses ${family}.`
        : `Applied ${label} font ${family} to ${applied} frame${applied === 1 ? "" : "s"}. Undo reverts it.`,
    );
  };

  /**
   * Imports one picked `.ttf`/`.otf` (issue #477).
   *
   * The seam is `io/fontAsset`'s: it validates the magic bytes, caps the size, parses the face
   * from the file's own tables and hashes the bytes. Nothing is written until all of that passed,
   * so a corrupt file leaves the document and the side-car exactly as they were. The bytes go into
   * the side-car first and the declaration second, so the canvas can paint the face on the very
   * render that adds it; registration needs both and happens in `useFontRegistry`, not here — one
   * registration path, the one the layout engine measured with.
   */
  const importFontFile = async (file: File) => {
    setFontImportMessage(null);
    setFontImporting(true);
    try {
      const font = await readFontAsset(file);
      if (Object.hasOwn(doc.assets, font.asset.id)) {
        setFontImportMessage(`${font.face.family} is already embedded in this document.`);
        return;
      }
      setAsset(font.asset.id, font.bytes);
      executeCommand({ type: "AddFontAsset", asset: font.asset });
      setFontImportMessage(
        `Added ${font.face.family} (${faceLabel(font.face)}). It now travels inside this document, on this page and in the PDF export.`,
      );
    } catch (error) {
      setFontImportMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setFontImporting(false);
    }
  };

  /**
   * Removes an embedded font no text resolves to.
   *
   * `fontFamilyInUse` walks the same cascade layout resolves runs through, so "unused" means the
   * removal cannot change what any run renders. The bytes are deliberately left in the side-car:
   * undoing the removal restores the declaration and the very same bytes, and `assetsForDocument`
   * only writes assets the document declares.
   */
  const removeEmbeddedFont = (font: EmbeddedFont) => {
    setFontImportMessage(null);
    if (font.face !== null && fontFamilyInUse(doc, font.face.family)) {
      setFontImportMessage(
        `${font.face.family} is still used by text in this document. Change those runs to another font first, then remove it.`,
      );
      return;
    }
    executeCommand({ type: "RemoveFontAsset", assetId: font.assetId });
    setFontImportMessage(
      `Removed ${font.face === null ? font.filename : font.face.family}. Undo restores it.`,
    );
  };

  const deleteSnippet = async (snippetId: string) => {
    setSnippetMessage(null);
    if (!(await removeSnippet(snippetId))) {
      setSnippetMessage("Could not delete the snippet on this machine.");
    }
  };

  const infoDirty = !businessInfoDraftMatches(infoDraft, savedInfo);

  const saveInfoDraft = () => {
    const result = saveInfo(infoDraft);
    if (!result.ok) {
      setInfoMessage(result.error);
      return;
    }
    setInfoDraft(businessInfoDraft(result.info));
    setInfoMessage(
      Object.keys(result.info).length === 0 ? "Business info cleared." : "Saved on this machine.",
    );
  };

  const applyInfoToDocument = () => {
    if (Object.keys(savedInfo).length === 0) {
      setInfoMessage("Fill in Business info and save it first.");
      return;
    }
    // One `executeBatch` of `UpdateText` commands: the engine records a single history entry
    // (#480), so ONE undo removes every value the profile wrote — the sample contact copy and any
    // `{{key}}` tokens alike. Never a direct document write.
    const { commands } = businessInfoUpdateCommands(doc, savedInfo);
    if (commands.length === 0) {
      setInfoMessage("This document has no business details to fill.");
      return;
    }
    executeBatch(commands);
    setInfoMessage(`Filled this document from Business info. Undo reverts it in one step.`);
  };

  return (
    <div
      ref={containerRef}
      data-testid="brand-kit-panel"
      role={variant === "inline" ? "region" : "dialog"}
      aria-label="Brand Kit"
      className={
        variant === "inline"
          ? "flex min-h-0 w-full flex-1 flex-col overflow-y-auto text-xs"
          : "absolute top-full right-0 z-50 mt-1 max-h-[70vh] w-72 overflow-y-auto rounded border border-neutral-600 bg-neutral-800 shadow-lg"
      }
    >
      <section className={SECTION}>
        <h2 className={SECTION_TITLE}>Brand colors</h2>
        {colors.length === 0 ? (
          <p className="text-[11px] text-neutral-400">
            Add up to {MAX_BRAND_COLORS} hex colors; they appear as swatches in color pickers.
          </p>
        ) : (
          <ul className="mb-2 flex flex-wrap gap-1.5">
            {colors.map((color) => (
              <li key={color} className="flex items-center gap-0.5">
                <button
                  type="button"
                  data-testid={`brand-color-apply-${color.slice(1).toLowerCase()}`}
                  title={`Apply ${color} to the selection`}
                  aria-label={`Apply brand color ${color} to the selection`}
                  onClick={() => applyColorToSelection(color)}
                  className="h-6 w-6 rounded border border-neutral-500"
                  style={{ backgroundColor: color }}
                />
                <button
                  type="button"
                  data-testid={`brand-color-remove-${color.slice(1).toLowerCase()}`}
                  title={`Remove ${color}`}
                  aria-label={`Remove brand color ${color}`}
                  onClick={() => removeColor(color)}
                  className="text-[11px] text-neutral-400 hover:text-neutral-200"
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        {colorMessage !== null && (
          <p
            data-testid="brand-color-message"
            role="status"
            className="mb-1 text-[11px] text-neutral-400"
          >
            {colorMessage}
          </p>
        )}
        <div className="flex items-center gap-1">
          <input
            data-testid="brand-color-input"
            aria-label="Brand color hex"
            aria-invalid={error !== null}
            placeholder="#1F6FEB"
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") submitColor();
            }}
            className={`${INPUT} w-24`}
          />
          {/* EyeDropper (#484): fill the hex field from the screen; Add is still the commit. */}
          {isEyeDropperSupported() && (
            <button
              type="button"
              data-testid="brand-color-pick"
              title="Pick a brand color from the screen"
              aria-label="Pick a brand color from the screen"
              onClick={() => {
                void pickColorFromScreen()
                  .then((hex) => {
                    if (hex === null) return;
                    setDraft(hex);
                    setError(null);
                  })
                  .catch(() => undefined);
              }}
              className={BUTTON}
            >
              Pick
            </button>
          )}
          <button
            type="button"
            data-testid="brand-color-add"
            onClick={submitColor}
            disabled={draft.trim() === ""}
            className={BUTTON}
          >
            Add
          </button>
          <span className="ml-auto text-[10px] text-neutral-400">
            {colors.length}/{MAX_BRAND_COLORS}
          </span>
        </div>
        {error !== null && (
          <p data-testid="brand-color-error" role="alert" className={ERROR}>
            {error}
          </p>
        )}
      </section>

      <section className={SECTION}>
        <h2 className={SECTION_TITLE}>Brand fonts</h2>
        <label className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-neutral-300">
          Heading
          <select
            data-testid="brand-font-heading"
            value={headingFont}
            onChange={(event) =>
              setHeadingFont(event.target.value as (typeof BUNDLED_FAMILIES)[number])
            }
            className={`${INPUT} w-36`}
          >
            {BUNDLED_FAMILIES.map((family) => (
              <option key={family} value={family}>
                {family}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center justify-between gap-2 text-[11px] text-neutral-300">
          Body
          <select
            data-testid="brand-font-body"
            value={bodyFont}
            onChange={(event) =>
              setBodyFont(event.target.value as (typeof BUNDLED_FAMILIES)[number])
            }
            className={`${INPUT} w-36`}
          >
            {BUNDLED_FAMILIES.map((family) => (
              <option key={family} value={family}>
                {family}
              </option>
            ))}
          </select>
        </label>
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          <button
            type="button"
            data-testid="brand-apply-heading"
            onClick={() => applyFontToSelection(headingFont, "heading")}
            title="Apply the heading face to every run of the selected text frames"
            className={BUTTON}
          >
            Apply heading
          </button>
          <button
            type="button"
            data-testid="brand-apply-body"
            onClick={() => applyFontToSelection(bodyFont, "body")}
            title="Apply the body face to every run of the selected text frames"
            className={BUTTON}
          >
            Apply body
          </button>
        </div>
        {fontMessage !== null && (
          <p
            data-testid="brand-font-message"
            role="status"
            className="mt-1 text-[11px] text-neutral-400"
          >
            {fontMessage}
          </p>
        )}
      </section>

      <section className={SECTION} data-testid="embedded-fonts-section">
        <h2 className={SECTION_TITLE}>Embedded fonts</h2>
        <p className="mb-1.5 text-[10px] leading-snug text-neutral-400">
          A borrowed .ttf or .otf travels inside this document, so the PDF and any other machine see
          the face you designed with.
        </p>
        <div className="mb-2 flex items-center gap-1">
          <input
            ref={fontFileRef}
            data-testid="font-import-input"
            type="file"
            accept=".ttf,.otf"
            aria-label="Import a font file"
            className="sr-only"
            onChange={(event) => {
              const file = event.target.files?.[0];
              // Reset first: picking the same file twice must fire another change event.
              event.target.value = "";
              if (file !== undefined) void importFontFile(file);
            }}
          />
          <button
            type="button"
            data-testid="font-import"
            onClick={() => fontFileRef.current?.click()}
            disabled={fontImporting}
            title="Embed a .ttf or .otf file in this document"
            className={BUTTON}
          >
            {fontImporting ? "Importing…" : "Import font…"}
          </button>
          <span className="ml-auto text-[10px] text-neutral-400">{imported.length} embedded</span>
        </div>
        {imported.length === 0 ? (
          <p className="text-[11px] text-neutral-400">No imported fonts in this document.</p>
        ) : (
          <ul className="space-y-1">
            {imported.map((font) => {
              const inUse = font.face !== null && fontFamilyInUse(doc, font.face.family);
              return (
                <li key={font.assetId} className="flex items-center gap-1">
                  <span
                    className="min-w-0 flex-1 truncate text-[11px] text-neutral-200"
                    title={font.filename}
                  >
                    {font.face === null ? font.filename : font.face.family}
                    <span className="text-neutral-400">
                      {font.face === null ? " · unreadable" : ` · ${faceLabel(font.face)}`}
                    </span>
                  </span>
                  <button
                    type="button"
                    data-testid={`font-remove-${font.assetId}`}
                    onClick={() => removeEmbeddedFont(font)}
                    disabled={inUse}
                    title={
                      inUse
                        ? `${font.face?.family ?? "This font"} is used by text in this document`
                        : "Remove from this document (undo restores it)"
                    }
                    className={BUTTON}
                  >
                    Remove
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {fontImportMessage !== null && (
          <p
            data-testid="font-import-message"
            role="status"
            className="mt-1 text-[11px] leading-snug text-neutral-400"
          >
            {fontImportMessage}
          </p>
        )}
      </section>

      <section className={SECTION} data-testid="business-info-section">
        <h2 className={SECTION_TITLE}>Business info</h2>
        <p className="mb-1.5 text-[10px] leading-snug text-neutral-400">
          Kept on this machine, never inside the document. Fill this open document&rsquo;s
          organization and contact details — sample copy or placeholders — in one undoable step.
        </p>
        <div className="mb-2 space-y-1">
          {BUSINESS_INFO_KEYS.map((key) => (
            <label key={key} className="block text-[11px] text-neutral-300">
              <span className="mb-0.5 block text-[10px] text-neutral-400">
                {BUSINESS_INFO_LABELS[key]}
              </span>
              <input
                data-testid={`business-info-${key}`}
                aria-label={BUSINESS_INFO_LABELS[key]}
                maxLength={500}
                placeholder={BUSINESS_INFO_PLACEHOLDERS[key]}
                value={infoDraft[key]}
                onChange={(event) => {
                  const value = event.target.value;
                  setInfoDraft((current) => ({ ...current, [key]: value }));
                  setInfoMessage(null);
                }}
                className={`${INPUT} block w-full`}
              />
            </label>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            data-testid="business-info-save"
            onClick={saveInfoDraft}
            disabled={!infoDirty}
            className={BUTTON}
          >
            Save
          </button>
          <button
            type="button"
            data-testid="business-info-apply"
            onClick={applyInfoToDocument}
            disabled={infoDirty}
            title={
              infoDirty
                ? "Save your changes before applying them"
                : "Fill this open document's business details"
            }
            className={BUTTON}
          >
            Apply to current document
          </button>
          {Object.keys(savedInfo).length > 0 && (
            <button
              type="button"
              data-testid="business-info-clear"
              onClick={() => {
                clearInfo();
                setInfoDraft(emptyBusinessInfoDraft());
                setInfoMessage("Business info cleared.");
              }}
              className={BUTTON}
            >
              Clear
            </button>
          )}
        </div>
        {infoMessage !== null && (
          <p
            data-testid="business-info-message"
            role="status"
            className="mt-1 text-[11px] text-neutral-400"
          >
            {infoMessage}
          </p>
        )}
      </section>

      <section className={SECTION}>
        <h2 className={SECTION_TITLE}>Snippets</h2>
        <div className="mb-2 flex items-center gap-1">
          <input
            data-testid="snippet-name"
            aria-label="Snippet name"
            placeholder={`Snippet ${snippets.length + 1}`}
            value={snippetName}
            onChange={(event) => {
              setSnippetName(event.target.value);
              setSnippetMessage(null);
            }}
            className={`${INPUT} min-w-0 flex-1`}
          />
          <button
            type="button"
            data-testid="snippet-save"
            onClick={() => void saveSelection()}
            disabled={selectedObjects.length === 0}
            title={
              editingMaster
                ? "Leave master-page editing to save a snippet"
                : selectedObjects.length === 0
                  ? "Select one or more objects on the page first"
                  : "Save the selection as a reusable snippet"
            }
            className={BUTTON}
          >
            Save selection
          </button>
        </div>
        {snippets.length === 0 ? (
          <p className="text-[11px] text-neutral-400">
            {snippetsLoading ? "Loading…" : "No snippets yet."}
          </p>
        ) : (
          <ul className="space-y-1">
            {snippets.map((snippet) => (
              <li key={snippet.id} className="flex items-center gap-1">
                <span
                  className="min-w-0 flex-1 truncate text-[11px] text-neutral-200"
                  title={snippet.name}
                >
                  {snippet.name}
                </span>
                <button
                  type="button"
                  data-testid={`snippet-insert-${snippet.id}`}
                  onClick={() => insertSnippet(snippet.id)}
                  disabled={editingMaster}
                  title={
                    editingMaster
                      ? "Leave master-page editing to insert a snippet"
                      : "Insert a copy"
                  }
                  className={BUTTON}
                >
                  Insert
                </button>
                <button
                  type="button"
                  data-testid={`snippet-delete-${snippet.id}`}
                  onClick={() => void deleteSnippet(snippet.id)}
                  aria-label={`Delete snippet ${snippet.name}`}
                  className={BUTTON}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        {snippetMessage !== null && (
          <p
            data-testid="snippet-message"
            role="status"
            className="mt-1 text-[11px] text-neutral-400"
          >
            {snippetMessage}
          </p>
        )}
        {snippetError !== null && (
          <p data-testid="snippet-error" role="alert" className={ERROR}>
            {snippetError}
          </p>
        )}
      </section>
    </div>
  );
}
