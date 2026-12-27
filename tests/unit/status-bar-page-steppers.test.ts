/**
 * The status bar's page steppers and the now-quiet font line (#587).
 *
 * Two separate claims, both structural rather than pixel-level:
 *
 *   - `stepPageIndex` is the whole stepping contract. The bar disables a button and refuses its
 *     click from the same `null`, so a greyed-out `‹` on page 1 and "the click did nothing" can
 *     never disagree, and neither edge of the document wraps around.
 *   - `Page X / Y` keeps exactly the text the E2E specs assert, the two steppers sit beside it in a
 *     labelled group, and `font-status` is painted `sr-only` only when the fonts are ready. The
 *     rendered markup here comes from the store's initial state (zustand's server snapshot is
 *     `getInitialState`), which is the *loading* state — so the same assertion proves the loading
 *     message stays visible, and the ready/error halves are read from the source.
 *
 * The live behaviour (a click moving the page, the ready line disappearing from the painted bar)
 * is covered in a browser by `tests/e2e/pages.spec.ts` and `tests/e2e/editor-shell.spec.ts`;
 * `tests/e2e/helpers.ts` `openEditor()` is the reason the ready text must stay in the DOM at all.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { StatusBar, stepPageIndex } from "../../apps/web/src/components/StatusBar.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const source = readFileSync(
  path.join(root, "apps", "web", "src", "components", "StatusBar.tsx"),
  "utf8",
);

function renderStatusBar(): string {
  return renderToStaticMarkup(
    createElement(StatusBar, { theme: "dark", onToggleTheme: () => undefined }),
  );
}

/** How many times `needle` appears in `haystack`. */
function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** The opening `<button …>` tag that carries `data-testid="<testId>"`. */
function buttonTag(markup: string, testId: string): string {
  const match = markup.match(new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`));
  if (match === null) throw new Error(`the status bar renders no ${testId} button`);
  return match[0];
}

/** The text between the `status-page` span's tags. */
function pageReadout(markup: string): string {
  const match = markup.match(/<span data-testid="status-page"[^>]*>([\s\S]*?)<\/span>/);
  if (match === null) throw new Error("the status bar renders no page readout");
  return match[1]!.trim();
}

const pageCount = useDocumentStore.getState().document.pages.length;

describe("stepPageIndex — one page at a time, never wrapping", () => {
  it("walks the interior of a multi-page document", () => {
    expect(stepPageIndex(0, +1, 3)).toBe(1);
    expect(stepPageIndex(1, +1, 3)).toBe(2);
    expect(stepPageIndex(2, -1, 3)).toBe(1);
    expect(stepPageIndex(1, -1, 3)).toBe(0);
  });

  it("returns null — not a wrapped index — at either edge", () => {
    // The regression this guards: `(index + delta + count) % count` would send page 1 back to the
    // last page, which is a different document position than "there is no previous page".
    expect(stepPageIndex(0, -1, 3)).toBeNull();
    expect(stepPageIndex(2, +1, 3)).toBeNull();
  });

  it("has no step at all in a one-page document", () => {
    expect(stepPageIndex(0, +1, 1)).toBeNull();
    expect(stepPageIndex(0, -1, 1)).toBeNull();
  });

  it("refuses a step that would leave an empty document", () => {
    expect(stepPageIndex(0, +1, 0)).toBeNull();
  });
});

describe("the status bar's page navigation", () => {
  const markup = renderStatusBar();

  it("renders one previous and one next button", () => {
    expect(occurrences(markup, 'data-testid="page-prev"')).toBe(1);
    expect(occurrences(markup, 'data-testid="page-next"')).toBe(1);
    expect(buttonTag(markup, "page-prev")).toContain('aria-label="Previous page"');
    expect(buttonTag(markup, "page-next")).toContain('aria-label="Next page"');
  });

  it("keeps the readout's exact text, so the specs that assert it still match", () => {
    // `tests/e2e/file-io.spec.ts` and `mail-merge.spec.ts` read `toContainText("Page 1 / 1")`.
    expect(pageReadout(markup)).toBe(`Page ${1} / ${pageCount}`);
    expect(markup).toContain('role="group"');
    expect(markup).toContain('aria-label="Page navigation"');
  });

  it("disables both steppers when the document has nowhere to step", () => {
    // Initial state: one page, so both answers from `stepPageIndex` are null.
    expect(pageCount).toBe(1);
    expect(buttonTag(markup, "page-prev")).toContain("disabled");
    expect(buttonTag(markup, "page-next")).toContain("disabled");
  });

  it("drives the same store action the pages rail drives", () => {
    // One action, so the rail and the bar cannot disagree about which page is active.
    expect(source).toMatch(
      /const setActivePage = useDocumentStore\(\(state\) => state\.setActivePage\)/,
    );
    expect(source).toMatch(/disabled=\{previousPageIndex === null\}/);
    expect(source).toMatch(/disabled=\{nextPageIndex === null\}/);
    expect(source).toMatch(/setActivePage\(previousPageIndex\)/);
    expect(source).toMatch(/setActivePage\(nextPageIndex\)/);
  });
});

describe("the status bar's font line", () => {
  const markup = renderStatusBar();

  it("stays a live region with all three messages in the DOM", () => {
    const region = markup.match(/<span[^>]*data-testid="font-status"[^>]*>([\s\S]*?)<\/span>/);
    if (region === null) throw new Error("the status bar renders no font-status region");
    expect(region[0]).toContain('role="status"');

    // Loading is the initial state, so it is also visible: the class is not `sr-only` yet.
    expect(region[1]).toContain("Loading bundled fonts");
    expect(region[0]).toContain('class="text-neutral-400"');

    // Ready and error are the other two branches of the same region (source, since the server
    // snapshot cannot be walked through the font loader's states).
    expect(source).toContain("`Fonts ready: ${fontState.faces} faces`");
    expect(source).toContain("`Font error: ${fontState.message}`");
  });

  it("hides only the ready line, and only visually", () => {
    // The DOM text is `openEditor()`'s readiness gate: `sr-only` keeps it readable by Playwright
    // and by a screen reader while taking it off the painted bar.
    expect(source).toMatch(/className=\{fontsReady \? "sr-only" : "text-neutral-400"\}/);
    expect(source).toMatch(/const fontsReady = fontState\.status === "ready"/);
    // A second, always-hidden span would be the wrong fix — the text must survive.
    expect(occurrences(source, 'data-testid="font-status"')).toBeGreaterThanOrEqual(1);
    expect(markup).toContain('data-testid="font-status"');
  });

  it("leaves the measurement probes hidden exactly as they were", () => {
    for (const testId of ['data-testid="font-probe"', 'data-testid="font-probes"']) {
      const tag = markup.match(new RegExp(`<span[^>]*${testId}[^>]*>`));
      if (tag === null) throw new Error(`missing ${testId}`);
      expect(tag[0]).toContain("sr-only");
      expect(tag[0]).toContain('aria-hidden="true"');
    }
  });
});
