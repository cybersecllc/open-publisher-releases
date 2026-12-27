import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Path-case contract: no two tracked paths may differ only in letter case.
 *
 * The Windows CI lane checks the repository out on a case-insensitive filesystem (NTFS). Two files
 * whose paths differ only in case are one file there: git materialises whichever it writes last, and
 * the compiler then resolves an import to the wrong one. The failure is a typecheck error that reads
 * like a missing export —
 * `error TS2724: '"./inspectorTabs.js"' has no exported member named 'InspectorTabs'` plus
 * `error TS1149: File name '...InspectorTabs.ts' differs from already included file name
 * '...inspectorTabs.ts' only in casing` — while the Linux lane is green, because the two names are
 * genuinely distinct files there. `#584` shipped exactly that pair (`InspectorTabs.tsx` beside
 * `inspectorTabs.ts`) and cost a red Windows run.
 *
 * The Linux unit lane is the cheap place to catch it: the collision exists in the index the moment
 * the file is added, so this test fails on the commit that introduces it, before either CI lane
 * spends a runner. It is a pure index check — no checkout on Windows needed.
 *
 * Git's `core.ignorecase` and the filesystem are irrelevant here: the question is whether the *tree*
 * is representable on a case-insensitive filesystem, which is a property of the tracked path list.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function trackedPaths(): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  return out.split("\0").filter((entry) => entry.length > 0);
}

describe("path case contract", () => {
  it("reads the real tracked tree, not an empty list", () => {
    const paths = trackedPaths();
    // Guards the extractor: a `git ls-files` that silently returned nothing would make the assertion
    // below pass while checking nothing at all.
    expect(paths.length).toBeGreaterThan(500);
    expect(paths).toContain("package.json");
  });

  it("has no two paths that differ only in letter case", () => {
    const byLowercase = new Map<string, string[]>();
    for (const tracked of trackedPaths()) {
      const key = tracked.toLowerCase();
      const existing = byLowercase.get(key);
      if (existing === undefined) byLowercase.set(key, [tracked]);
      else existing.push(tracked);
    }
    const collisions = [...byLowercase.values()]
      .filter((group) => group.length > 1)
      .map((group) => group.sort().join("  <->  "))
      .sort();
    expect(collisions).toEqual([]);
  });
});
