/**
 * Accessibility contract for the editor shell (#40, audit items A1–A4).
 *
 * The audit in `docs/ACCESSIBILITY.md` is only trustworthy if the fixes it records are the fixes
 * that shipped. These tests derive each claim from the source the shell actually renders:
 *
 * - one `<h1>` anchors the heading hierarchy (A1);
 * - every complementary landmark is named (A2);
 * - the skip link is the first focusable element and points at a focusable `<main>` (A3);
 * - a `:focus-visible` ring is authored and its colour clears 3:1 against both shell surfaces (A4).
 *
 * They also keep the audit and the code in the same PR: A1–A4 must be gone from its open items and
 * recorded as fixed. A source read is enough here because the components are plain JSX with no
 * conditional wrapper around these attributes; the Playwright run in `editor-shell.spec.ts` proves
 * the keyboard path in a real browser.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webSrc = path.join(root, "apps", "web", "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    return statSync(full).isDirectory()
      ? sourceFiles(full)
      : /\.(ts|tsx|css)$/.test(entry)
        ? [full]
        : [];
  });
}

function read(relative: string): string {
  return readFileSync(path.join(webSrc, relative), "utf8");
}

/** `path.relative` uses `\` on Windows; assertions name POSIX paths on every runner. */
function relativePosix(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join("/");
}

/** WCAG 2.1 relative luminance + contrast ratio, so the ring claim is measured, not asserted. */
function luminance(hex: string): number {
  const value = hex.replace("#", "");
  const channels = [0, 2, 4].map(
    (offset) => Number.parseInt(value.slice(offset, offset + 2), 16) / 255,
  );
  const linear = channels.map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((left, right) => right - left) as [
    number,
    number,
  ];
  return (light + 0.05) / (dark + 0.05);
}

/** The open-items table ids, read from the audit itself. */
function openItemIds(): string[] {
  const audit = readFileSync(path.join(root, "docs", "ACCESSIBILITY.md"), "utf8");
  const section = audit.slice(audit.indexOf("## Open items"));
  return [...section.matchAll(/^\| (A\d+) \|/gm)].map((match) => match[1]!);
}

describe("accessibility shell contract", () => {
  it("keeps the heading hierarchy anchored at h1", () => {
    const headings: { file: string; count: number }[] = [];
    for (const file of sourceFiles(webSrc)) {
      if (!file.endsWith(".tsx")) continue;
      const count = (readFileSync(file, "utf8").match(/<h1[\s>]/g) ?? []).length;
      if (count > 0) headings.push({ file: relativePosix(webSrc, file), count });
    }
    // One h1 per screen: the editor shell's names the open document; the crash screen replaces the
    // whole shell (it is the only thing on screen), so its headline is the document's h1.
    expect(headings).toEqual([
      { file: "App.tsx", count: 1 },
      { file: "components/AppErrorBoundary.tsx", count: 1 },
    ]);
    // The h1 is the document's name, not the product's (#40, A1), and it is visually hidden so the
    // visible toolbar layout does not change.
    expect(read("App.tsx")).toMatch(/<h1 className="sr-only">\{documentTitle\}<\/h1>/);
    expect(read("components/Toolbar.tsx")).not.toMatch(/<h1[\s>]/);
  });

  it("renders a skip link as the first focusable that targets a focusable main region", () => {
    const app = read("App.tsx");
    const anchor = app.indexOf('data-testid="skip-link"');
    expect(anchor).toBeGreaterThan(-1);
    expect(app.indexOf("<Toolbar")).toBeGreaterThan(anchor);
    expect(app).toMatch(/href="#opub-main"/);
    expect(app).toMatch(/<main[\s\S]*?id="opub-main"[\s\S]*?tabIndex=\{-1\}/);
    // The skip control's own name, not just its presence.
    expect(app).toMatch(/Skip to canvas/);
  });

  it("names every landmark", () => {
    // The toolbar, canvas and status bar have no visible heading of their own, so each carries an
    // aria-label; the asides name themselves the same way, and the mail-merge aside is a dialog
    // named by its own heading (#40, A2).
    expect(read("components/Toolbar.tsx")).toMatch(/<header[\s\S]*?aria-label="Toolbar"/);
    expect(read("App.tsx")).toMatch(/<main[\s\S]*?aria-label="Canvas"/);
    expect(read("components/StatusBar.tsx")).toMatch(/<footer[\s\S]*?aria-label="Status bar"/);
    expect(read("components/LeftStudioRail.tsx")).toMatch(/<nav[\s\S]*?aria-label="Studio"/);
    expect(read("components/PagesRail.tsx")).toMatch(/<aside[\s\S]*?aria-label="Pages"/);
    expect(read("components/Inspector.tsx")).toMatch(/<aside[\s\S]*?aria-label="Inspector"/);
    // The mail-merge aside is a dialog, so its name comes from aria-labelledby, not a label.
    expect(read("components/MailMergePanel.tsx")).toMatch(
      /<aside[\s\S]*?aria-labelledby="mail-merge-title"/,
    );
  });

  it("authors a focus ring that clears 3:1 against both shell surfaces", () => {
    const css = read("styles.css");
    const rule = css.match(/:focus-visible\s*\{([\s\S]*?)\}/)?.[1] ?? "";
    const outline = rule.match(/outline:\s*(\d+)px solid (#[0-9a-f]{6})/i);
    expect(outline).not.toBeNull();
    const [, width, colour] = outline!;
    expect(Number(width)).toBeGreaterThanOrEqual(2);
    // neutral-800 panels and neutral-900 shell: the two surfaces the ring is drawn on.
    expect(contrast(colour!, "#262626")).toBeGreaterThanOrEqual(3);
    expect(contrast(colour!, "#171717")).toBeGreaterThanOrEqual(3);
    expect(rule).toMatch(/outline-offset:\s*[1-9]/);
  });

  it("records A1–A5 as fixed and no longer open in the audit", () => {
    const open = openItemIds();
    for (const id of ["A1", "A2", "A3", "A4", "A5"]) expect(open).not.toContain(id);
    const audit = readFileSync(path.join(root, "docs", "ACCESSIBILITY.md"), "utf8");
    expect(audit).toMatch(/## Fixes landed/);
    for (const id of ["A1", "A2", "A3", "A4", "A5"]) expect(audit).toContain(`| ${id} |`);
  });
});
