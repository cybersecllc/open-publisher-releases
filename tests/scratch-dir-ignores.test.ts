/**
 * GUARD (docs/GUARDS.md row 62): every directory a test or a workflow writes inside the checkout
 * must be ignored by the lint and format passes and by git.
 *
 * The layout tests transpile their own runtime into `packages/layout/test/.tmp-*` and remove it in
 * `afterAll`, so a job cancelled mid-test leaves the directory behind on a runner's persistent
 * workspace. ESLint's flat config does not read `.gitignore`, so the NEXT job's `eslint .` globs
 * the leftover generated JavaScript and fails with `no-undef` on Node globals (`structuredClone`,
 * `TextDecoder`, ...) — a red that names none of the branch's files. The same class hit the Windows
 * lane once already with a leftover `release-msi/latest.json` (see tests/release-gate.test.ts).
 *
 * The check is derived from the source rather than hand-listed: it finds every `path.join(here,
 * ".tmp-…")` scratch directory declared by a test file and requires each one to be ignored in
 * `eslint.config.js`, `.prettierignore` and `.gitignore`.
 *
 * The same row covers generated release artifacts: `scripts/generate-sbom.mjs` writes a CycloneDX
 * SBOM wherever `--out` points, and a manual root-level run was committed with #567 and sat in the
 * tree until 2026-12-30 — an artifact nobody means to track, which every clone and snapshot then
 * carries. The second case below holds the ignore patterns and refuses a tracked path that matches
 * them, so the next accidental `git add` fails here instead of landing.
 */
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SCRATCH = /path\.join\(here,\s*"(\.tmp-[a-z0-9-]+)"\)/g;

interface ScratchDir {
  /** Repo-relative directory of the test file that writes the scratch dir. */
  readonly dir: string;
  readonly testFile: string;
}

async function listTestFiles(directory: string): Promise<string[]> {
  const found: string[] = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true, recursive: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".test.ts")) continue;
    found.push(path.join(entry.parentPath, entry.name));
  }
  return found;
}

async function scratchDirs(): Promise<ScratchDir[]> {
  const testFiles: string[] = [];
  for (const top of ["packages", "apps", "tests"]) {
    testFiles.push(...(await listTestFiles(path.join(root, top))));
  }
  const dirs: ScratchDir[] = [];
  for (const file of testFiles) {
    const source = await readFile(file, "utf8");
    for (const match of source.matchAll(SCRATCH)) {
      const name = match[1] as string;
      // Forward slashes: the ignore files spell repo-relative POSIX paths, and path.relative
      // returns backslashes on Windows.
      const relative = path.relative(root, path.dirname(file)).split(path.sep).join("/");
      dirs.push({
        dir: path.posix.join(relative, name),
        testFile: file,
      });
    }
  }
  return dirs;
}

function ignoreLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim().replace(/,$/, ""))
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

describe("test scratch dirs are ignored like build output (GUARDS row 62)", () => {
  it("every scratch dir a test writes is ignored by ESLint, Prettier and git", async () => {
    const [eslintConfig, prettierIgnore, gitIgnore] = await Promise.all([
      readFile(path.join(root, "eslint.config.js"), "utf8"),
      readFile(path.join(root, ".prettierignore"), "utf8"),
      readFile(path.join(root, ".gitignore"), "utf8"),
    ]);
    const directories = await scratchDirs();
    expect(
      directories.length,
      "no `.tmp-*` scratch dir discovered — the scan pattern or roots are wrong",
    ).toBeGreaterThan(0);

    const eslintLines = ignoreLines(eslintConfig);
    const prettierLines = ignoreLines(prettierIgnore);
    const gitLines = ignoreLines(gitIgnore);

    for (const { dir, testFile } of directories) {
      const where = `${dir} (written by ${path.relative(root, testFile)})`;
      expect(
        eslintLines,
        `${where} is not ignored by ESLint (a leftover copy breaks the next lint run)`,
      ).toContain(`"${dir}/**"`);
      expect(prettierLines, `${where} is not ignored by Prettier`).toContain(dir);
      expect(
        gitLines.includes(dir) || gitLines.includes(`${dir}/`),
        `${where} is not ignored by git`,
      ).toBe(true);
    }
  });
});

/** Release artifacts a generator writes; never source, and a tracked copy rides in every clone. */
const GENERATED_ARTIFACTS = [
  /^(?:.*\/)?open-publisher_[^/]*_sbom\.cdx\.json$/,
  /^(?:.*\/)?SHA256SUMS\.txt$/,
];

function trackedPaths(): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  return out.split("\0").filter((entry) => entry.length > 0);
}

describe("generated release artifacts are ignored and never tracked (GUARDS row 62)", () => {
  it("keeps the SBOM and checksum-list patterns in .gitignore", async () => {
    const gitLines = ignoreLines(await readFile(path.join(root, ".gitignore"), "utf8"));
    // The exact pattern strings the generator's default output needs; a broadened or renamed entry
    // that no longer covers the default name fails here.
    expect(gitLines, "the generator's default SBOM name is not ignored").toContain(
      "open-publisher_*_sbom.cdx.json",
    );
    expect(gitLines, "a SHA256SUMS.txt written beside the checkout is not ignored").toContain(
      "SHA256SUMS.txt",
    );
    // Negative control on the matcher itself: the pattern list must actually catch the name the
    // committed artifact carried, and must not catch ordinary sources.
    expect(GENERATED_ARTIFACTS.some((re) => re.test("open-publisher_0.3.1_sbom.cdx.json"))).toBe(
      true,
    );
    expect(GENERATED_ARTIFACTS.some((re) => re.test("packages/core/src/index.ts"))).toBe(false);
  });

  it("has no tracked SBOM or checksum list", () => {
    const paths = trackedPaths();
    // Guards the extractor: an empty list would make the assertion below pass while checking
    // nothing at all.
    expect(paths.length).toBeGreaterThan(500);
    const tracked = paths.filter((entry) => GENERATED_ARTIFACTS.some((re) => re.test(entry)));
    expect(
      tracked,
      "a generated release artifact is tracked; remove it with `git rm` and keep the .gitignore pattern",
    ).toEqual([]);
  });
});
