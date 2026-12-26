/**
 * Issues #475: the Left Studio rail's **Page parts…** entry point, and the §5 copy rule.
 *
 * Two user-visible bugs, pinned here without a browser:
 *
 *  1. `rail-element-page-parts` rendered permanently `disabled` with a tooltip promising the
 *     feature "arrives with the gallery dialog", while the gallery had already shipped — the
 *     toolbar's `Insert → Page parts…` opens it. The button must be a live control, and it must
 *     drive the *same* `PagePartsDialog` the toolbar mounts, not a second implementation.
 *  2. User-facing tooltips leaked internal GitHub issue numbers (`(#169)`, `(#263)`), which
 *     `docs/SPEC.md` §5 forbids: visible chrome carries plain-English labels, no internal IDs and
 *     no debug telemetry.
 *
 * The rail is rendered with `react-dom/server` (this repo has no jsdom). The rail reads its drawer
 * placement from `useStudioRailStore`, whose server snapshot is the initial state — hence the
 * store mock below, which pins the drawer on Elements → Insert where the insert buttons live.
 * The dialog wiring itself is asserted from source, the same way `tests/web-studio-rail.test.ts`
 * asserts the rail is mounted from the shell: a static render cannot expose an event handler, and
 * a second dialog is exactly the regression being guarded against.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/** The slice of the rail store the drawer reads while it renders the Insert section. */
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
const webSrc = path.join(root, "apps", "web", "src");

function read(source: string): string {
  return readFileSync(path.join(root, "apps", "web", "src", source), "utf8");
}

/** The attributes that render as user-visible chrome: hover tooltips and accessible labels. */
const CHROME_ATTRIBUTES = [
  "title",
  "aria-label",
  "aria-description",
  "aria-roledescription",
  "aria-valuetext",
  "placeholder",
  "alt",
] as const;

/** `(#263)`, `#169` — the shapes an internal issue reference leaks in. */
const ISSUE_ID = /#\d{2,4}\b/g;

/**
 * Drops comment-only lines so source comments keep their issue references (they are documentation,
 * not chrome) while every line that can carry rendered copy is kept. Line-based on purpose: a
 * full tokenizer has to survive regex literals, and a rule this narrow does not need one.
 */
function renderedLines(source: string): string[] {
  return source.split("\n").flatMap((line) => {
    const trimmed = line.trimStart();
    const comment = ["//", "*", "/*", "*/", "{/*"].some((prefix) => trimmed.startsWith(prefix));
    return comment ? [] : [line];
  });
}

/** Every string that can reach the screen from a `.tsx` file: chrome attributes and text nodes. */
function chromeStrings(source: string): string[] {
  const found: string[] = [];
  const attributes = new RegExp(
    `(?:${CHROME_ATTRIBUTES.join("|")})\\s*=\\s*(?:"([^"]*)"|'([^']*)'|\\{\\s*"([^"]*)"\\s*\\})`,
    "g",
  );
  for (const line of renderedLines(source)) {
    for (const match of line.matchAll(attributes)) {
      const value = match[1] ?? match[2] ?? match[3];
      if (value !== undefined) found.push(value);
    }
    for (const match of line.matchAll(/>([^<>{}]+)</g)) {
      const text = (match[1] as string).trim();
      if (text !== "") found.push(text);
    }
  }
  return found;
}

function collectTsx(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsx(full, out);
      continue;
    }
    if (entry.isFile() && (entry.name.endsWith(".tsx") || entry.name.endsWith(".ts"))) {
      out.push(full);
    }
  }
  return out;
}

describe("Left Studio rail — Page parts entry point (#475)", () => {
  const markup = renderToStaticMarkup(createElement(LeftStudioRail));

  /** The rail's opening button tag, as rendered. */
  function buttonTag(testId: string): string {
    const match = /<button[^>]*data-testid="([^"]+)"[^>]*>/g;
    for (const tag of markup.matchAll(match)) {
      if ((tag[1] as string) === testId) return tag[0];
    }
    throw new Error(`no <button data-testid="${testId}"> in the rail markup`);
  }

  it("renders Page parts… as an enabled control, not a disabled placeholder", () => {
    const tag = buttonTag("rail-element-page-parts");
    // The shared `DRAWER_BUTTON` class list mentions `disabled:` variants; the *attribute* is what
    // makes the control inert.
    expect(tag).not.toContain('disabled=""');
    expect(markup).toContain("Page parts…");
  });

  it("is enabled alongside the other insert entry points", () => {
    for (const testId of [
      "rail-element-qr",
      "rail-element-page-border",
      "rail-element-page-parts",
    ]) {
      expect(buttonTag(testId)).not.toContain('disabled=""');
    }
  });

  it("opens the shared PagePartsDialog instead of a second gallery dialog", () => {
    const source = read("components/LeftStudioRail.tsx");
    // One dialog implementation, imported — never re-declared here.
    expect(source).toContain('import { PagePartsDialog } from "./PagePartsDialog";');
    // The button opens it, and it is mounted with the same open/close pair the QR dialog uses.
    expect(source).toContain('data-testid="rail-element-page-parts"');
    expect(source).toMatch(
      /data-testid="rail-element-page-parts"\s*\n\s*onClick=\{\(\) => setOpenDialog\("parts"\)\}/,
    );
    expect(source).toContain(
      '<PagePartsDialog open={openDialog === "parts"} onClose={closeDialog} />',
    );
  });
});

describe("visible chrome carries no internal issue IDs (SPEC §5)", () => {
  it("keeps the two reported tooltips in plain English", () => {
    expect(read("components/LeftStudioRail.tsx")).not.toContain(
      "Page Parts arrive with the gallery",
    );
    expect(read("components/Toolbar.tsx")).not.toContain("before exporting (#169)");
  });

  it("scans the whole component tree rather than a hand-picked pair of files", () => {
    const files = collectTsx(webSrc).filter((file) => file.endsWith(".tsx"));
    const strings = files.flatMap((file) => chromeStrings(readFileSync(file, "utf8")));
    expect(files.length).toBeGreaterThan(30);
    expect(strings.length).toBeGreaterThan(300);
  });

  it("finds no issue-id-shaped string in any title, aria-label or text node under apps/web/src", () => {
    const leaks: string[] = [];
    for (const file of collectTsx(webSrc)) {
      for (const value of chromeStrings(readFileSync(file, "utf8"))) {
        for (const match of value.matchAll(ISSUE_ID)) {
          leaks.push(`${path.relative(root, file)}: ${match[0]} in ${JSON.stringify(value)}`);
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it("would catch a regression: the scanner flags a leaked tooltip", () => {
    const sample = '<button title="Check this document (#169)" type="button">';
    const found = chromeStrings(sample).flatMap((value) => [...value.matchAll(ISSUE_ID)]);
    expect(found.map((match) => match[0])).toEqual(["#169"]);
  });
});
