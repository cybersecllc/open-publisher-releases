/**
 * Accessibility contract for live regions (#40, audit item A11).
 *
 * `docs/ACCESSIBILITY.md` §5 recorded that the app announced errors but left every *progress*
 * signal silent: the export's progress and completion lines, and the status bar's font state,
 * changed in place with no `aria-live` and no `role="status"`. A screen-reader user pressed
 * Export and heard nothing until an error appeared.
 *
 * These tests derive the fix from the source that ships it, so the audit cannot drift from the
 * code:
 *
 * - the export progress and completion paragraphs are `role="status"` and the text that changes
 *   is inside them (not in a static wrapper beside them);
 * - the export *error* stays `role="alert"`, so it is not downgraded to a polite region;
 * - the status bar's font state is `role="status"` and carries the three state strings;
 * - every `role="status"` element is addressable by `data-testid`, which is what lets the
 *   Playwright run in `tests/e2e/editor-shell.spec.ts` point at the region that changes;
 * - no region is assertive: nothing here interrupts the user mid-typing.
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
    return statSync(full).isDirectory() ? sourceFiles(full) : /\.tsx$/.test(entry) ? [full] : [];
  });
}

function read(relative: string): string {
  return readFileSync(path.join(webSrc, relative), "utf8");
}

/** The opening tag of the single element carrying a `data-testid`, across the line breaks JSX uses. */
function tagWithTestId(source: string, testId: string): string {
  const matches = [
    ...source.matchAll(new RegExp(`<[A-Za-z][^>]*data-testid="${testId}"[^>]*>`, "gs")),
  ];
  expect(matches, `expected exactly one element with data-testid="${testId}"`).toHaveLength(1);
  return matches[0]![0];
}

/** The text between an opening tag and the next closing tag of the same element. */
function textAfterTag(source: string, openingTag: string): string {
  const start = source.indexOf(openingTag) + openingTag.length;
  const closing = source.indexOf("</", start);
  return source.slice(start, closing === -1 ? undefined : closing);
}

describe("accessibility live-region contract", () => {
  it("announces export progress and completion from inside a status region", () => {
    const dialog = read("components/ExportDialog.tsx");

    const progress = tagWithTestId(dialog, "export-progress");
    expect(progress).toContain('role="status"');
    // The message that changes per step must be a child of the region, not a sibling of it.
    expect(textAfterTag(dialog, progress)).toContain("status.progress.message");

    const done = tagWithTestId(dialog, "export-done");
    expect(done).toContain('role="status"');
    // The completion text is one message the run composed (PDF or image), not static markup.
    expect(textAfterTag(dialog, done)).toContain("status.message");
  });

  it("keeps the export failure assertive as an alert, not a status", () => {
    const error = tagWithTestId(read("components/ExportDialog.tsx"), "export-error");
    expect(error).toContain('role="alert"');
    expect(error).not.toContain('role="status"');
  });

  it("announces the status bar's font state", () => {
    const bar = read("components/StatusBar.tsx");
    const region = tagWithTestId(bar, "font-status");
    expect(region).toContain('role="status"');

    // All three states that can replace each other live inside the one region.
    const content = textAfterTag(bar, region);
    expect(content).toContain("Loading bundled fonts");
    expect(content).toContain("Fonts ready");
    expect(content).toContain("Font error");

    // The measurement probe is a data dump, not an announcement: it stays out of the region.
    const probe = tagWithTestId(bar, "font-probe");
    expect(probe).not.toContain('role="status"');

    // …and it is not visible text either (#185). `sr-only` keeps the JSON in the DOM for the
    // smoke E2E's exact-measurement assertion while taking it out of the painted status bar;
    // `aria-hidden` keeps it out of the accessibility tree. A visible text/colour class coming
    // back here is the regression this assertion exists for.
    expect(probe).toContain("sr-only");
    expect(probe).toContain('aria-hidden="true"');
    expect(probe).not.toMatch(/text-neutral-\d00/);
  });

  it("makes every status region addressable by data-testid", () => {
    const regions: { file: string; tag: string }[] = [];
    for (const file of sourceFiles(webSrc)) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/<[A-Za-z][^>]*role="status"[^>]*>/gs)) {
        regions.push({ file: path.basename(file), tag: match[0] });
      }
    }
    // Export progress, export completion, font state, plus the pre-existing warning regions.
    expect(regions.length).toBeGreaterThanOrEqual(5);
    const unaddressable = regions
      .filter(({ tag }) => !tag.includes("data-testid="))
      .map(({ file, tag }) => `${file}: ${tag.replace(/\s+/g, " ").slice(0, 60)}`);
    expect(unaddressable).toEqual([]);
  });

  it("never uses an assertive live region", () => {
    const assertive = sourceFiles(webSrc).flatMap((file) => {
      const source = readFileSync(file, "utf8");
      return source.includes('aria-live="assertive"') ? [path.basename(file)] : [];
    });
    expect(assertive).toEqual([]);
  });

  it("records A11 as fixed and no longer open in the audit", () => {
    const audit = readFileSync(path.join(root, "docs", "ACCESSIBILITY.md"), "utf8");
    const open = audit.slice(audit.indexOf("## Open items"));
    expect([...open.matchAll(/^\| (A\d+) \|/gm)].map((match) => match[1]!)).not.toContain("A11");

    const fixed = audit.slice(audit.indexOf("## Fixes landed"), audit.indexOf("## Open items"));
    expect(fixed).toMatch(/^\| A11 \|.*role="status"/m);
  });
});
