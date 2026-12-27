/**
 * Issue #588 — the Elements drawer's visual preview cards, and the Icons sub-tab.
 *
 * The live walkthrough of v0.4.0 found the Elements → Insert section was four bare text buttons
 * (`QR code…`, `Icon…`, `Page border…`, `Page parts…`) that opened modals with no preview of what
 * was about to be inserted. Every entry is now a compact card: a miniature SVG of the thing it
 * inserts plus a one-line description, and Shapes joins them with its own picker row.
 *
 * The rail is rendered with `react-dom/server` (this repo has no jsdom), so the drawer placement is
 * pinned with the same store mock `tests/web-studio-rail-page-parts.test.ts` uses. Event handlers
 * are not reachable from static markup, so the sub-tab wiring is asserted from source — the
 * property that matters is that `pointerdown` and `click` both run the *same* writer, which is what
 * makes the switch survive the icon panel's focus-induced scroll.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

interface MockRailState {
  readonly rail: { readonly tab: string; readonly drawerOpen: boolean };
  readonly elementsSection: string;
  readonly clickTab: () => void;
  readonly setElementsSection: () => void;
}

vi.mock("../apps/web/src/state/studioRailStore.js", () => ({
  useStudioRailStore: (selector: (state: MockRailState) => unknown) =>
    selector({
      rail: { tab: "elements", drawerOpen: true },
      elementsSection: "insert",
      clickTab: () => undefined,
      setElementsSection: () => undefined,
    }),
}));

const { LeftStudioRail } = await import("../apps/web/src/components/LeftStudioRail.js");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(source: string): string {
  return readFileSync(path.join(root, "apps", "web", "src", source), "utf8");
}

/** The five insert destinations the issue names, in drawer order, with their visible title. */
const CARDS = [
  { testId: "rail-element-shapes", title: "Shapes" },
  { testId: "rail-element-qr", title: "QR code" },
  { testId: "rail-element-icon", title: "Icons" },
  { testId: "rail-element-page-border", title: "Page border" },
  { testId: "rail-element-page-parts", title: "Page parts" },
] as const;

describe("Elements drawer — visual preview cards (#588)", () => {
  const markup = renderToStaticMarkup(createElement(LeftStudioRail));

  /** The `<button …>` opening tag for a test id, as rendered. */
  function cardTag(testId: string): string {
    for (const tag of markup.matchAll(/<button[^>]*data-testid="([^"]+)"[^>]*>/g)) {
      if (tag[1] === testId) return tag[0];
    }
    throw new Error(`no <button data-testid="${testId}"> in the rail markup`);
  }

  it("renders one card per destination, Shapes first", () => {
    let cursor = -1;
    for (const card of CARDS) {
      const position = markup.indexOf(`data-testid="${card.testId}"`);
      expect(position, `missing ${card.testId}`).toBeGreaterThan(-1);
      expect(position, `${card.testId} is out of order`).toBeGreaterThan(cursor);
      cursor = position;
    }
  });

  it("gives every card a miniature SVG preview, not just a label", () => {
    for (const card of CARDS) {
      const start = markup.indexOf(`data-testid="${card.testId}"`);
      const end = markup.indexOf("</button>", start);
      const body = markup.slice(start, end);
      expect(body, `${card.testId} has no <svg> preview`).toContain("<svg");
      // The preview is decorative: the card's title and description carry the meaning.
      expect(body).toContain('aria-hidden="true"');
    }
  });

  it("describes each destination in one line instead of bare button text", () => {
    for (const card of CARDS) {
      expect(markup).toContain(`>${card.title}<`);
    }
    // The old text-button copy is gone; these were the four "no idea what this inserts" labels.
    expect(markup).not.toContain("QR code…");
    expect(markup).not.toContain("Page border…");
    for (const description of [
      "Drag a box, oval, line or star onto the page.",
      "Point a phone at a URL, phone or email.",
      "Offline symbols, recoloured before insert.",
      "A rule, frame or corner set around the page.",
      "Callouts, ribbons and gallery furniture.",
    ]) {
      expect(markup, `missing description: ${description}`).toContain(description);
    }
  });

  it("opens the Shapes card as an expandable chooser for the six drawable kinds", () => {
    const source = read("components/LeftStudioRail.tsx");
    // The card is a disclosure, so a screen reader is told whether the row is showing.
    expect(cardTag("rail-element-shapes")).toContain('aria-expanded="false"');
    const kinds = [...source.matchAll(/kind: "(rect|ellipse|line|arrow|polygon|star)"/g)].map(
      (match) => match[1],
    );
    expect(kinds).toEqual(["rect", "ellipse", "line", "arrow", "polygon", "star"]);
    // Choosing a shape arms the same draw tool the toolbar's Insert menu uses — no document write
    // here, so there is no history entry until the drag commits one `CreateObject`.
    expect(source).toMatch(/onClick=\{\(\) => setDrawTool\(shape\.kind\)\}/);
  });
});

describe("Elements drawer — Icons sub-tab switching (#588)", () => {
  it("commits the sub-tab on pointerdown and click, through one writer", () => {
    const source = read("components/LeftStudioRail.tsx");
    // Both buttons run the same helper, so a lost `click` (the icon panel focuses its search field
    // and scrolls the drawer between pointer-down and pointer-up) cannot leave the drawer stuck.
    for (const testId of ["rail-elements-insert", "rail-elements-icons"]) {
      const block = source.slice(source.indexOf(`data-testid="${testId}"`));
      const button = block.slice(0, block.indexOf("</button>"));
      expect(button, `${testId} does not switch on pointerdown`).toContain(
        "onPointerDown={() => chooseElementsSection(",
      );
      expect(button, `${testId} does not switch on click`).toContain(
        "onClick={() => chooseElementsSection(",
      );
    }
    // Keyboard activation only fires `click`, which is why that handler stays.
    expect(source).toContain(
      'const chooseElementsSection = (section: "insert" | "icons") => setElementsSection(section);',
    );
  });

  it("keeps exactly one writer for the sub-section, so Insert and Icon… cannot disagree", () => {
    const source = read("components/LeftStudioRail.tsx");
    const directCalls = [...source.matchAll(/\bsetElementsSection\(/g)].map((match) => match[0]);
    // The store's setter appears once, inside `chooseElementsSection`; everything else routes there.
    expect(directCalls).toHaveLength(1);
    expect(source).toContain("<IconPickerPanel />");
  });
});
