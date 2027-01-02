/**
 * The editor's print path (issue #38): the trigger and the stylesheet.
 *
 * the development repository's M6-GATE page row 7 recorded the gap this closes: the shell registered `print_window`, the
 * bridge forwarded it as `window.opubDesktop.print()`, and *nothing in `apps/web` called either* —
 * no menu item, no chord, no print CSS. These tests pin the two halves that close it:
 *
 *   - **The trigger** (`apps/web/src/print/printDocument.ts`): the desktop bridge's `print` wins
 *     when it is there (a real IPC call to the registered `print_window` command); `window.print()`
 *     is the browser path; a bridge without `print` falls through to the browser rather than
 *     dead-ending; and with neither surface the call fails loudly instead of silently doing
 *     nothing.
 *   - **The stylesheet** (`apps/web/src/styles.css`, `@media print`): chrome is hidden, the
 *     pan/zoom transform on the page stack is flattened, each sheet takes its physical point size
 *     from `--opub-page-width` / `--opub-page-height` (which `Pasteboard` sets inline) and breaks
 *     after itself, and the SVG canvas is stretched to the sheet. Every `[data-testid]` the print
 *     block hides is checked to exist in `apps/web/src`, so a rename cannot leave a selector that
 *     silently stops matching.
 *
 * A third assertion keeps the trigger *the only* print entry point: no other file under
 * `apps/web/src` may call `.print(` itself, or the desktop/browser choice could be bypassed.
 */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { setDesktopBridgeForTests, type OpubDesktopBridge } from "../apps/web/src/io/desktop.js";
import { printDocument, PrintUnavailableError } from "../apps/web/src/print/printDocument.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(root, "apps", "web", "src");

/** A minimal bridge that reports `isDesktop` and carries the four byte commands. */
function bridge(overrides: Partial<OpubDesktopBridge> = {}): OpubDesktopBridge {
  return {
    isDesktop: true,
    open: async () => null,
    saveAs: async () => null,
    readDocument: async () => new Uint8Array(),
    writeDocument: async () => {},
    ...overrides,
  };
}

/** A fake `window` exposing just `print`, so the browser branch is observable. */
function host() {
  return { print: vi.fn<() => void>() };
}

beforeEach(() => {
  setDesktopBridgeForTests(null);
});

describe("print trigger — which path prints", () => {
  it("calls the desktop shell's print command when the bridge is live", async () => {
    const native = vi.fn(async () => {});
    setDesktopBridgeForTests(bridge({ print: native }));
    const browser = host();

    const route = await printDocument(browser);

    expect(route).toBe("native");
    expect(native).toHaveBeenCalledTimes(1);
    expect(native).toHaveBeenCalledWith();
    // The native path must not also call window.print(): that would double-prompt in the shell.
    expect(browser.print).not.toHaveBeenCalled();
  });

  it("falls back to window.print() when no desktop bridge is present", async () => {
    const browser = host();

    const route = await printDocument(browser);

    expect(route).toBe("browser");
    expect(browser.print).toHaveBeenCalledTimes(1);
  });

  it("uses the browser path when the bridge exists but carries no print command", async () => {
    // An older or partially stubbed bridge: a print request must not dead-end on a capability gap.
    setDesktopBridgeForTests(bridge());
    const browser = host();

    expect(await printDocument(browser)).toBe("browser");
    expect(browser.print).toHaveBeenCalledTimes(1);
  });

  it("refuses to report success when neither surface exists", async () => {
    setDesktopBridgeForTests(null);

    await expect(printDocument(undefined)).rejects.toBeInstanceOf(PrintUnavailableError);
  });

  it("is the only place under apps/web/src that prints", async () => {
    const offenders: string[] = [];
    for (const file of await typescriptSources(SRC)) {
      if (path.relative(SRC, file) === path.join("print", "printDocument.ts")) continue;
      const text = stripComments(await readFile(file, "utf8"));
      if (/\.print\s*\(/.test(text)) offenders.push(path.relative(root, file));
    }
    expect(offenders).toEqual([]);
  });
});

describe("print trigger — reaches the user from the editor", () => {
  it("is the File menu's Print item and the Ctrl/Cmd+P chord", async () => {
    const toolbar = await readFile(path.join(SRC, "components", "Toolbar.tsx"), "utf8");
    // #436 moved every File-menu button onto `FileMenuItem`, so the identifier is the `testId` prop
    // and the component itself renders `data-testid={testId}`. The contract is unchanged: the Print
    // item exists, and activating it runs `printDocument`.
    expect(toolbar, "the File menu has no Print item").toMatch(/testId="file-print"/);
    expect(toolbar, "FileMenuItem no longer renders data-testid").toContain("data-testid={testId}");
    expect(toolbar, "the Print item does not call printDocument").toMatch(
      /testId="file-print"[\s\S]{0,300}printDocument\(\)/,
    );

    const io = await readFile(path.join(SRC, "components", "OpubIo.tsx"), "utf8");
    // The chord used to be a `key === "p"` literal inside OpubIo. It is now one mapping
    // (`matchDocumentShortcut` in apps/web/src/editing/shortcuts.ts) that both the handler and the
    // in-app cheat sheet read, so the assertion follows the chord to its single source and checks
    // that OpubIo still runs printDocument for that action - not that the old literal survives.
    const shortcuts = await readFile(path.join(SRC, "editing", "shortcuts.ts"), "utf8");
    expect(shortcuts, "no Ctrl/Cmd+P mapping in matchDocumentShortcut").toMatch(
      /case "p":[\s\S]{0,80}return "print"/,
    );
    expect(io, "OpubIo does not dispatch the print action").toMatch(
      /action === "print"[\s\S]{0,200}printDocument\(\)/,
    );
  });
});

describe("print stylesheet — chrome, sheets and page breaks", () => {
  it("hides editor chrome and flattens the page stack under print media", async () => {
    const css = await readFile(path.join(SRC, "styles.css"), "utf8");
    const block = printBlock(css);

    // A print block at all, with the paper running to the trim edge.
    expect(block).toContain("@page");
    expect(block).toMatch(/@page\s*\{[^}]*margin:\s*0/);

    for (const chrome of [
      "toolbar",
      "pages-rail",
      "inspector",
      "status-bar",
      "ruler-x",
      "ruler-y",
      // v0.3.0 overlays that float above the canvas (#461).
      "quick-format-bar",
      "canvas-mode-banner",
      "toast-host",
      "ruler-corner",
    ]) {
      expect(block, `print CSS does not hide ${chrome}`).toContain(`[data-testid="${chrome}"]`);
    }
    expect(block, "toolbar/rail/inspector are not display:none").toMatch(/display:\s*none/);

    // The pan/zoom transform is what would print a scaled, clipped fragment of the document.
    expect(block).toMatch(/\[data-testid="page-stack"\]\s*\{[^}]*transform:\s*none\s*!important/);
    expect(block).toMatch(/\[data-testid="pasteboard"\]\s*\{[^}]*overflow:\s*visible/);
  });

  it("sizes each sheet in points and breaks the page after it", async () => {
    const css = await readFile(path.join(SRC, "styles.css"), "utf8");
    const block = printBlock(css);

    expect(block).toMatch(/width:\s*var\(--opub-page-width/);
    expect(block).toMatch(/height:\s*var\(--opub-page-height/);
    expect(block).toMatch(/break-after:\s*page/);
    expect(block, "the SVG canvas is not stretched to the sheet").toMatch(
      /\[data-testid="page"\]\s*>\s*svg\s*\{[^}]*width:\s*100%\s*!important/,
    );

    // The custom properties the print block reads must be set by the component that knows the page.
    const pasteboard = await readFile(path.join(SRC, "components", "Pasteboard.tsx"), "utf8");
    expect(pasteboard).toContain("--opub-page-width");
    expect(pasteboard).toContain("--opub-page-height");
  });

  it("names only test ids that exist in the shell", async () => {
    const css = await readFile(path.join(SRC, "styles.css"), "utf8");
    const block = printBlock(css);
    const sources = (
      await Promise.all((await typescriptSources(SRC)).map((f) => readFile(f, "utf8")))
    ).join("\n");

    const ids = [...block.matchAll(/\[data-testid="([^"]+)"\]/g)].map((match) => match[1]!);
    expect(ids.length).toBeGreaterThan(5);
    // Some ids are computed in the component (`data-testid={axis === "x" ? "ruler-x" : …}`,
    // ``data-testid={`${testId}-backdrop`}``); the literal still has to exist in the source.
    const missing = [...new Set(ids)].filter(
      (id) => !sources.includes(`data-testid="${id}"`) && !sources.includes(`"${id}"`),
    );
    expect(missing, "print CSS targets a test id nothing renders").toEqual([]);
  });
});

/** Comments can name `window.print()` in prose; only executable text counts. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** The text of the `@media print { … }` block, following nested braces. */
function printBlock(css: string): string {
  const start = css.search(/@media\s+print\s*\{/);
  if (start === -1) return "";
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
