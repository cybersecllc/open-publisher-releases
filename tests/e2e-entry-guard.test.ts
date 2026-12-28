import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * E2E entry guard: no spec navigates with a bare `page.goto`, so editor readiness stays in
 * `openEditor()` in `tests/e2e/helpers.ts` instead of being reimplemented (or forgotten) per spec.
 *
 * Lesson 39: a spec that fails on three unrelated branches is a flaky spec, not three
 * regressions. The fix was to gate on the editor being ready — the bundled fonts resolved and the
 * first page canvas painted, each at the suite's 30 s ceiling — in one shared entry point. Specs
 * that kept their own `page.goto` drifted back to fixed waits, and nothing asserted the helper was
 * used, so this guard fails naming any spec under `tests/e2e/` that calls `page.goto(` directly.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const E2E_DIR = "tests/e2e";

/**
 * Specs that deliberately check a non-editor page and may navigate directly. Keyed by filename
 * relative to `tests/e2e/` with the reason it is exempt; currently empty.
 */
const EXEMPT_SPECS: Readonly<Record<string, string>> = {};

/** Removes line and block comments, preserving line breaks so reported line numbers stay exact. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

interface Violation {
  readonly file: string;
  readonly line: number;
}

async function directNavigations(): Promise<{ scanned: number; violations: Violation[] }> {
  const entries = await readdir(path.join(root, E2E_DIR), { withFileTypes: true });
  const specs = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".spec.ts"))
    .map((entry) => entry.name)
    .sort();

  const violations: Violation[] = [];
  for (const name of specs) {
    if (name in EXEMPT_SPECS) continue;
    const text = await readFile(path.join(root, E2E_DIR, name), "utf8");
    const lines = stripComments(text).split("\n");
    lines.forEach((lineText, index) => {
      if (/page\.goto\s*\(/.test(lineText)) violations.push({ file: name, line: index + 1 });
    });
  }
  return { scanned: specs.length, violations };
}

describe("e2e specs enter the editor through openEditor() (#674)", () => {
  it("fails naming any spec that calls page.goto directly", async () => {
    const { scanned, violations } = await directNavigations();
    expect(scanned, "no e2e specs found — the scan root moved").toBeGreaterThan(0);
    expect(
      violations.map(
        ({ file, line }) =>
          `${E2E_DIR}/${file}:${line} calls page.goto directly — use openEditor() from ${E2E_DIR}/helpers.ts`,
      ),
      "an e2e spec bypasses the shared editor entry point",
    ).toEqual([]);
  });
});
