/**
 * Preview Mode (#479): `W`, the toolbar's Preview button and `Escape`, through the real store.
 *
 * Preview is the one plain-key *view* toggle in the editor, so the assertions here are the ones a
 * user would notice:
 *
 *   - the chord is registered in the view table (which the in-app cheat sheet and `docs/SHORTCUTS.md`
 *     both read) and matches only as a plain `W` — never `Mod+W`, which is the close-window chord;
 *   - typing `w` into a text field does nothing, because a field owns its own characters;
 *   - toggling it flips one boolean on the store and leaves the document, the dirty flag, the undo
 *     stack, the zoom, the selection and the other view flags (grid/guides/flow) untouched — which
 *     is what "leaving the mode restores the previous chrome" means in practice;
 *   - `Escape` leaves the mode and does *not* also clear the selection that the mode must give back.
 *
 * The stylesheet half — that the chrome it hides is the same id list the print block hides, and that
 * each sheet is clipped to its trim box — is pinned here too, because the ids live in one file and a
 * rename in a component would otherwise leave a selector that silently stops matching.
 */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { beforeEach, describe, expect, it } from "vitest";

import { leavePreviewMode, runViewAction } from "../../apps/web/src/editing/EditingLayer.js";
import {
  SHORTCUT_TABLE,
  VIEW_SHORTCUT_TABLE,
  matchEditingShortcut,
  shortcutGroups,
} from "../../apps/web/src/editing/shortcuts.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = path.join(root, "apps", "web", "src");

function state() {
  return useDocumentStore.getState();
}

function press(key: string, extra: Record<string, unknown> = {}): string | null {
  return matchEditingShortcut({ key, target: { tagName: "BODY" }, ...extra });
}

beforeEach(() => {
  state().setDocument(createStarterDocument());
  useDocumentStore.setState({
    selectedObjectIds: [],
    zoom: 1,
    pan: { x: 0, y: 0 },
    showGrid: false,
    showFlow: false,
    showGuides: true,
    previewMode: false,
  });
});

describe("Preview Mode — the shortcut (#479)", () => {
  it("is registered as a view action, so the cheat sheet advertises it", () => {
    const row = VIEW_SHORTCUT_TABLE.find((entry) => entry.action === "togglePreview");
    expect(row, "VIEW_SHORTCUT_TABLE has no Preview Mode row").toBeDefined();
    expect(row?.keys).toBe("W");

    // The in-app sheet is generated from the live table, so the row has to arrive there too.
    const view = shortcutGroups().find((group) => group.id === "view");
    expect(view?.rows.map((entry) => entry.id)).toContain("togglePreview");
    // A plain `W` must not also be an edit-table action: one key, one handler.
    expect(SHORTCUT_TABLE.some((entry) => entry.action === ("togglePreview" as never))).toBe(false);
  });

  it("matches a plain W and no modifier chord", () => {
    expect(press("w")).toBe("togglePreview");
    expect(press("W")).toBe("togglePreview");

    // Mod+W / Cmd+W close a window or a tab; Alt+W is a menu accelerator.
    expect(press("w", { ctrlKey: true })).toBeNull();
    expect(press("w", { metaKey: true })).toBeNull();
    expect(press("w", { altKey: true })).toBeNull();
    // Shift+W is a capital letter typed on purpose, not the toggle.
    expect(press("W", { shiftKey: true })).toBeNull();
  });

  it("yields while a text field has focus", () => {
    const fields = [
      { tagName: "TEXTAREA" },
      { tagName: "INPUT", type: "text" },
      { tagName: "INPUT", type: "search" },
      { tagName: "SELECT" },
      { isContentEditable: true },
    ];
    for (const target of fields) {
      expect(matchEditingShortcut({ key: "w", target }), JSON.stringify(target)).toBeNull();
    }

    // A non-text input (a button, a range) does not own the key, so the toggle still fires there.
    expect(matchEditingShortcut({ key: "w", target: { tagName: "INPUT", type: "button" } })).toBe(
      "togglePreview",
    );
  });
});

describe("Preview Mode — entering and leaving", () => {
  it("flips one store boolean and reports the change", () => {
    expect(state().previewMode).toBe(false);

    expect(runViewAction("togglePreview")).toBe(true);
    expect(state().previewMode).toBe(true);

    expect(runViewAction("togglePreview")).toBe(true);
    expect(state().previewMode).toBe(false);
  });

  it("never touches the document, the dirty flag or the undo stack", () => {
    const before = state().document;

    expect(runViewAction("togglePreview")).toBe(true);
    expect(runViewAction("togglePreview")).toBe(true);

    const after = state();
    expect(after.document).toBe(before);
    expect(after.dirty).toBe(false);
    expect(after.canUndo).toBe(false);
    expect(after.canRedo).toBe(false);
  });

  it("restores the chrome it found, rather than showing everything", () => {
    // A user who had the grid on, guides off and flow arrows on, zoomed in with a selection.
    useDocumentStore.setState({
      showGrid: true,
      showGuides: false,
      showFlow: true,
      zoom: 2,
      pan: { x: 120, y: -40 },
      selectedObjectIds: [state().document.pages[0]?.objects[0]?.id ?? "none"],
    });
    const view = {
      showGrid: state().showGrid,
      showGuides: state().showGuides,
      showFlow: state().showFlow,
      zoom: state().zoom,
      pan: { ...state().pan },
      selected: [...state().selectedObjectIds],
    };

    expect(runViewAction("togglePreview")).toBe(true);
    // Entering changes nothing but the flag: the overlays are hidden by the shell, not switched off.
    expect(state().showGrid).toBe(true);
    expect(state().showGuides).toBe(false);
    expect(state().showFlow).toBe(true);

    expect(runViewAction("togglePreview")).toBe(true);
    // Leaving gives back exactly what was there — guides stay off, the grid stays on.
    expect(state().previewMode).toBe(false);
    expect(state().showGrid).toBe(view.showGrid);
    expect(state().showGuides).toBe(view.showGuides);
    expect(state().showFlow).toBe(view.showFlow);
    expect(state().zoom).toBe(view.zoom);
    expect(state().pan).toEqual(view.pan);
    expect(state().selectedObjectIds).toEqual(view.selected);
  });

  it("Escape leaves the mode and spares the selection", () => {
    const page = state().document.pages[0];
    const ids = page === undefined ? [] : page.objects.slice(0, 1).map((object) => object.id);
    useDocumentStore.setState({ selectedObjectIds: ids, previewMode: true });

    expect(leavePreviewMode()).toBe(true);
    expect(state().previewMode).toBe(false);
    // The selection the user had is part of the chrome Preview Mode gives back.
    expect(state().selectedObjectIds).toEqual(ids);

    // With the mode off, Escape is not this function's business: `editor.ts` clears the selection.
    expect(leavePreviewMode()).toBe(false);
    expect(state().previewMode).toBe(false);
  });
});

describe("Preview Mode — where it is wired", () => {
  async function source(...parts: string[]): Promise<string> {
    return readFile(path.join(SRC, ...parts), "utf8");
  }

  it("is dispatched by the editing layer for both keys", async () => {
    const layer = await source("editing", "EditingLayer.tsx");
    expect(layer, "EditingLayer does not run the togglePreview action").toMatch(
      /action === "togglePreview"[\s\S]{0,80}runViewAction\(action\)/,
    );
    expect(layer, "Escape does not leave Preview Mode").toMatch(
      /action === "escape" && leavePreviewMode\(\)/,
    );
    // The canvas's own Escape handler must not clear the selection out from under the mode: it
    // yields while the mode is on, and once `EditingLayer` has consumed the press it yields to the
    // `preventDefault` too (leaving the mode must give the selection back).
    const pasteboard = await source("components", "Pasteboard.tsx");
    expect(pasteboard, "Pasteboard clears the selection while previewing").toMatch(
      /if \(store\.previewMode\) return;/,
    );
    expect(
      pasteboard,
      "Pasteboard clears the selection after Preview Mode consumed Escape",
    ).toMatch(/event\.defaultPrevented\) return;[\s\S]{0,120}clearSelection/);
  });

  it("is a toolbar control bound to the same store action", async () => {
    const toolbar = await source("components", "Toolbar.tsx");
    expect(toolbar, "the toolbar has no Preview toggle").toContain('data-testid="toggle-preview"');
    expect(toolbar, "the Preview toggle does not report its pressed state").toMatch(
      /data-testid="toggle-preview"[\s\S]{0,160}aria-pressed=\{previewMode\}/,
    );
    // The toggle lives in the `View ▾` popover (#582), so it presses the handler the toolbar passes
    // down rather than reaching into the store itself.
    expect(toolbar, "the Preview toggle is not wired to the View menu's handler").toMatch(
      /data-testid="toggle-preview"[\s\S]{0,400}onClick=\{onPreview\}/,
    );
    // …and that handler is still the one store action the `W` chord runs.
    expect(toolbar, "Preview is not bound to the store flag").toMatch(
      /onPreview=\{\(\) => setPreviewMode\(!previewMode\)\}/,
    );
    // The control is behind a trigger, not gone: the popover that holds it is on the bar.
    expect(toolbar, "the toolbar has no View popover trigger").toContain('data-testid="view-menu"');
  });

  it("cannot trap the user: the exit control is outside the hidden chrome", async () => {
    const app = await source("App.tsx");
    expect(app, "the shell does not mirror the mode onto a data attribute").toContain(
      'data-preview={previewMode ? "on" : "off"}',
    );
    // It is a sibling of the toolbar/status bar, not a child of them, and it clears the flag.
    expect(app).toMatch(/data-testid="preview-exit"[\s\S]{0,220}setPreviewMode\(false\)/);
  });
});

describe("Preview Mode — stylesheet", () => {
  const cssPath = path.join(SRC, "styles.css");

  /** The ids named by a selector list. */
  function ids(block: string): string[] {
    return [...block.matchAll(/\[data-testid="([^"]+)"\]/g)].map((match) => match[1]!);
  }

  /** The text of the `@media print { … }` block, following nested braces. */
  function printBlock(css: string): string {
    const start = css.search(/@media\s+print\s*\{/);
    const open = css.indexOf("{", start);
    let depth = 0;
    for (let index = open; index < css.length; index += 1) {
      if (css[index] === "{") depth += 1;
      else if (css[index] === "}") {
        depth -= 1;
        if (depth === 0) return css.slice(open + 1, index);
      }
    }
    return "";
  }

  /** The `:is(…)` list of the Preview Mode rule — the chrome it hides. */
  function previewBlock(css: string): string {
    const start = css.indexOf('[data-preview="on"]');
    expect(start, "styles.css has no Preview Mode rule").toBeGreaterThan(-1);
    const open = css.indexOf(":is(", start);
    expect(open, "the Preview Mode rule is not one selector list").toBeGreaterThan(-1);
    const end = css.indexOf(")", open);
    return css.slice(open, end);
  }

  it("hides the same chrome the print stylesheet hides", async () => {
    const css = await readFile(cssPath, "utf8");
    // Only the print block's FIRST rule — "1. Chrome. Nothing here is on paper." — is the
    // comparable list. The rules after it trade the live shell for paper of their own
    // (`app-shell`, `pasteboard`, `page-stack`, `page`), and Preview Mode must keep those
    // visible: it proofs the page that is already painted instead of rendering a print sheet.
    const block = printBlock(css);
    const from = block.indexOf("[data-testid=");
    const printed = new Set(ids(block.slice(from, block.indexOf("{", from))));
    const previewed = new Set(ids(previewBlock(css)));

    // An open dialog is a dialog, not chrome: printing hides it, Preview Mode leaves it alone
    // (`preview-exit` is not the only way out of a modal, and a hidden modal holds focus).
    const modals = new Set(["export-dialog"]);
    const nonModal = [...printed].filter((id) => !modals.has(id) && !id.endsWith("-backdrop"));

    // The preview list must carry every non-modal id the print block carries…
    expect(nonModal.filter((id) => !previewed.has(id))).toEqual([]);
    // …and no id the print block does not: one list, two triggers.
    expect([...previewed].filter((id) => !printed.has(id))).toEqual([]);
    // It hides something, and it is not a second, narrower idea of "chrome".
    expect(previewed.size).toBeGreaterThan(10);
  });

  it("clips each sheet to its trim box", async () => {
    const css = await readFile(cssPath, "utf8");
    expect(css).toMatch(
      /\[data-preview="on"\]\s*\[data-testid="page"\]\s*\{[^}]*overflow:\s*hidden\s*!important/,
    );
  });

  it("names only test ids that exist in the shell", async () => {
    const css = await readFile(cssPath, "utf8");
    const sources = (
      await Promise.all((await typescriptSources(SRC)).map((file) => readFile(file, "utf8")))
    ).join("\n");
    const missing = [...new Set(ids(previewBlock(css)))].filter(
      (id) => !sources.includes(`data-testid="${id}"`) && !sources.includes(`"${id}"`),
    );
    expect(missing, "Preview Mode CSS targets a test id nothing renders").toEqual([]);
  });
});

/** Every `.ts`/`.tsx` file under `dir`, recursively. */
async function typescriptSources(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const found: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await typescriptSources(full)));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) found.push(full);
  }
  return found;
}
