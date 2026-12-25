/**
 * Accessibility contract for page reorder (#40, audit item A5).
 *
 * `docs/ACCESSIBILITY.md` §2 recorded that a page could only be reordered by dragging its
 * thumbnail: the row had pointer handlers and no key handler, and there were no move controls.
 * This derives the fix from the JSX the rail really renders — each row carries a named
 * up/down pair plus `ArrowUp`/`ArrowDown` on the focused row — and pins that both inputs reach the
 * existing `reorderPage` command rather than a second document store.
 *
 * The rail is plain JSX with no conditional wrapper around these controls, so a source read is
 * exact here. The Playwright journey in `tests/e2e/pages.spec.ts` proves the keyboard path in a
 * real browser, where the row really moves.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const railPath = path.join(root, "apps", "web", "src", "components", "PagesRail.tsx");
const auditPath = path.join(root, "docs", "ACCESSIBILITY.md");

function rail(): string {
  return readFileSync(railPath, "utf8");
}

/** The JSX of one control, from its `data-testid` back to the opening `<button`, through its close. */
function buttonBlock(testId: string): string {
  const source = rail();
  const marker = source.indexOf(`data-testid="${testId}"`);
  expect(marker, `PagesRail.tsx renders no ${testId} control`).toBeGreaterThan(-1);
  const start = source.lastIndexOf("<button", marker);
  const end = source.indexOf("</button>", marker);
  return source.slice(start, end);
}

/** The open-items table ids, read from the audit itself. */
function openItemIds(): string[] {
  const audit = readFileSync(auditPath, "utf8");
  const section = audit.slice(audit.indexOf("## Open items"));
  return [...section.matchAll(/^\| (A\d+) \|/gm)].map((match) => match[1]!);
}

describe("accessibility contract: page reorder", () => {
  it("puts a named move-up and move-down button on every page row", () => {
    const source = rail();
    // One pair per row, inside the ``pages.map`` block, not a single global control.
    expect(source.match(/data-testid="page-move-up"/g) ?? []).toHaveLength(1);
    expect(source.match(/data-testid="page-move-down"/g) ?? []).toHaveLength(1);

    const up = buttonBlock("page-move-up");
    const down = buttonBlock("page-move-down");
    // Native buttons, so Enter/Space operate them without a key handler of their own.
    expect(up).toMatch(/type="button"/);
    expect(down).toMatch(/type="button"/);
    // The accessible name reports the page's position, so a screen reader can tell rows apart.
    expect(up).toMatch(/aria-label=\{`Move page \$\{index \+ 1\} up`\}/);
    expect(down).toMatch(/aria-label=\{`Move page \$\{index \+ 1\} down`\}/);
  });

  it("disables the arrows that would leave the document, and only those", () => {
    const up = buttonBlock("page-move-up");
    const down = buttonBlock("page-move-down");
    expect(up).toMatch(/disabled=\{index === 0\}/);
    expect(down).toMatch(/disabled=\{index === pages\.length - 1\}/);
  });

  it("routes both buttons and the arrow keys through the page-reorder command", () => {
    const source = rail();
    // One helper owns the move, so the drop, a button and a key cannot disagree.
    expect(source).toMatch(/const movePage = \(/);
    expect(source).toMatch(/reorderPage\(index, to\);/);
    // Buttons dispatch the move for their own row, naming the control that must keep focus.
    expect(buttonBlock("page-move-up")).toMatch(
      /onClick=\{\(\) => movePage\(index, index - 1, "up"\)\}/,
    );
    expect(buttonBlock("page-move-down")).toMatch(
      /onClick=\{\(\) => movePage\(index, index \+ 1, "down"\)\}/,
    );
    // Each button carries the page id it belongs to, so focus can be restored by identity after
    // the row's index-based label changes.
    expect(buttonBlock("page-move-up")).toMatch(/data-move-page-id=\{page\.id\}/);
    expect(buttonBlock("page-move-down")).toMatch(/data-move-direction="down"/);
    // The focused row handles ArrowUp/ArrowDown itself, clamped at the ends.
    expect(source).toMatch(/onKeyDown=\{\(event\) => onThumbKeyDown\(index, event\)\}/);
    expect(source).toMatch(/event\.key !== "ArrowUp" && event\.key !== "ArrowDown"/);
    expect(source).toMatch(/event\.preventDefault\(\);/);
    // Focus stays with the page: rows are keyed by the page id, and the move records the page id it
    // must refocus because React's reorder moves the node (Chromium blurs a node moved in the DOM).
    expect(source).toMatch(/key=\{page\.id\}/);
    expect(source).toMatch(/focusAfterMove\.current = \{ pageId, target \};/);
    expect(source).toMatch(/data-testid="page-thumb"\]\[data-page-id=/);
  });

  it("uses the shared store engine instead of constructing a second DocumentStore", () => {
    const source = rail();
    expect(source).not.toMatch(/new DocumentStore\(/);
    expect(source).toMatch(
      /const reorderPage = useDocumentStore\(\(state\) => state\.reorderPage\)/,
    );
  });

  it("records A5 as fixed and no longer open in the audit", () => {
    expect(openItemIds()).not.toContain("A5");

    const audit = readFileSync(auditPath, "utf8");
    const fixed = audit.slice(audit.indexOf("## Fixes landed"));
    expect(fixed).toContain("| A5 |");
  });
});
