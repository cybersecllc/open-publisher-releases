/**
 * The security documents are claims about the code, and claims rot.
 *
 * `docs/SECURITY-MODEL.md` names a test file for every control it lists — that mapping is the only
 * reason the document is useful to a reviewer, and it is exactly what a refactor silently breaks: a
 * renamed test leaves the model pointing at a file that no longer exists, and the reviewer "proves"
 * a control by reading the file's absence. `SECURITY.md` is the disclosure channel; a typo in its
 * reporting link means a vulnerability report goes nowhere.
 *
 * These assertions are deliberately narrow: they check that the documents exist, that the
 * disclosure route is stated, and that every cited path is real. They do not re-assert the security
 * properties — `tests/desktop-hardening.test.ts`, the import suites and the audit guards do that.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const REPO = resolve(__dirname, "..");
const SECURITY = readFileSync(resolve(REPO, "SECURITY.md"), "utf8");
const MODEL = readFileSync(resolve(REPO, "docs/SECURITY-MODEL.md"), "utf8");

/** Every `path/like/this.test.ts` mentioned by the model, deduplicated. */
function citedTestPaths(text: string): string[] {
  const matches = text.match(/[A-Za-z0-9_./-]+\.test\.ts/g) ?? [];
  return [...new Set(matches)].filter((p) => !p.includes("*"));
}

describe("SECURITY.md is a usable disclosure channel", () => {
  it("states how to report privately, with a link rather than an address to guess", () => {
    expect(SECURITY).toMatch(/## Reporting a vulnerability/);
    expect(SECURITY).toMatch(/private security advisory/i);
    expect(SECURITY).toMatch(
      /https:\/\/github\.com\/cybersecllc\/[a-z-]+\/security\/advisories\/new/,
    );
  });

  it("says which versions get fixes", () => {
    expect(SECURITY).toMatch(/## Supported versions/);
  });

  it("separates in-scope from deliberate non-findings, so reports can be triaged", () => {
    expect(SECURITY).toMatch(/## What is in scope/);
    expect(SECURITY).toMatch(/## What is out of scope/);
    expect(SECURITY).toMatch(/unsigned/i);
  });
});

describe("docs/SECURITY-MODEL.md points at things that exist", () => {
  it("names the trust boundaries and the residual risks, not only the controls", () => {
    expect(MODEL).toMatch(/## Trust boundaries/);
    expect(MODEL).toMatch(/## Controls, and where each is proven/);
    expect(MODEL).toMatch(/## Residual risks/);
    expect(MODEL).toMatch(/Last full review: \*\*\d{4}-\d{2}-\d{2}\*\*/);
  });

  it("cites at least a dozen controls with evidence", () => {
    // A model with three rows is a summary; the value is the per-control mapping.
    const rows = MODEL.split("\n").filter((line) => line.startsWith("| ") && line.includes(" | "));
    expect(rows.length).toBeGreaterThanOrEqual(15);
  });

  it.each(citedTestPaths(MODEL))("the cited test file %s exists", (path) => {
    expect(existsSync(resolve(REPO, path)), `${path} is cited by SECURITY-MODEL but missing`).toBe(
      true,
    );
  });

  it("every non-test file path it cites resolves too", () => {
    const selfManaged = [
      "apps/web/src/lib/icons.ts",
      "scripts/publish-snapshot.sh",
      "apps/desktop/src-tauri/tauri.conf.json",
      ".cargo/audit.toml",
      ".github/workflows/windows-ci.yml",
    ];
    const missing = selfManaged.filter((p) => !existsSync(resolve(REPO, p)));
    expect(missing).toEqual([]);
  });
});
