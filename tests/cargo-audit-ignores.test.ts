/**
 * The cargo-audit ignore list is a hole in a gate that otherwise says "every vulnerability blocks".
 * A hole is acceptable only while every entry is argued, dated, and re-checked — so this test pins
 * the list rather than trusting a comment beside it.
 *
 * Why each assertion exists:
 * - an ignore with no reason is a silent waiver, so the reason must name the advisory and say why
 *   the crate is unreachable;
 * - an ignore with no review date never gets re-examined;
 * - a second ignore means someone widened the gate without a decision, which is the failure this
 *   file exists to prevent.
 *
 * The list is empty since the zbus lock moved to 5.19.2 (#695): the one entry it carried,
 * RUSTSEC-2026-0724, is no longer reported at all on that lock. An empty list is the strictest
 * state, so the rationale checks below are exercised against synthetic blocks (positive and
 * negative controls) rather than against the file on disk — a vacuous `it.each([])` would guard
 * nothing the moment an entry is added back.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const REPO = resolve(__dirname, "..");
const CONFIG_PATH = resolve(REPO, ".cargo/audit.toml");

interface AuditConfig {
  ids: string[];
  ignoredBlock: string;
}

/** Reads the `ignore = [...]` list and the comment block that precedes it. */
export function parseAuditConfig(text: string): AuditConfig {
  const ignoreMatch = /ignore\s*=\s*\[([\s\S]*?)\n\]/.exec(text);
  if (!ignoreMatch?.[1]) return { ids: [], ignoredBlock: "" };
  // Strip comment lines first: the rationale quotes advisory titles, and a naive match would read
  // those quotes as more advisory ids (caught by this test's own first run).
  const body = ignoreMatch[1]
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
  const ids = [...body.matchAll(/"([^"]+)"/g)].flatMap((m) => (m[1] ? [m[1]] : []));
  // Everything from the `[advisories]` header to the closing bracket: the block the reviewer reads.
  const start = text.indexOf("[advisories]");
  const ignoredBlock =
    start >= 0 ? text.slice(start, ignoreMatch.index + ignoreMatch[0].length) : "";
  return { ids, ignoredBlock };
}

/**
 * Problems with the block that accompanies a set of ignored advisories: each id must carry a
 * reason, a reachability argument, a reason the usual fix does not exist, and a review date, and
 * the block must state the shipped platform so the argument can be falsified.
 */
export function rationaleProblems(ids: readonly string[], block: string): string[] {
  const problems: string[] = [];
  for (const id of ids) {
    if (!block.includes(id)) problems.push(`${id}: no entry`);
    if (!/target_os = "linux"|Linux/.test(block)) problems.push(`${id}: no reachability argument`);
    if (!/no published|pins? `\^5|patch\.crates-io/.test(block))
      problems.push(`${id}: no reason the fix does not exist`);
    if (!/Review:.*\d{4}-\d{2}-\d{2}/.test(block)) problems.push(`${id}: no review date`);
    if (!/msi/i.test(block) || !/Windows/i.test(block))
      problems.push(`${id}: does not state the shipped platform`);
  }
  return problems;
}

/** Advisories this project has decided, in writing, that it can live with. */
export const ALLOWED_IGNORES: readonly string[] = [];

const text = readFileSync(CONFIG_PATH, "utf8");
const { ids, ignoredBlock } = parseAuditConfig(text);

describe("cargo-audit ignores are a bounded, argued list", () => {
  it("reads the config the CI job actually reads", () => {
    // The workflow invokes `cargo audit --file apps/desktop/src-tauri/Cargo.lock` from the repo
    // root, and cargo-audit looks for `.cargo/audit.toml` there. Proved by running that exact
    // command locally on 2026-12-27: with the file the job exits 0, without it exits 1.
    expect(text).toMatch(/^\[advisories\]$/m);
    expect(text).toMatch(/^ignore\s*=\s*\[/m);
  });

  it("ignores exactly the advisories the project has decided on, no more", () => {
    expect(ids).toEqual([...ALLOWED_IGNORES]);
  });

  it("adds no rationale-free entry when the list is empty", () => {
    expect(rationaleProblems(ids, ignoredBlock)).toEqual([]);
  });
});

const argued = [
  "[advisories]",
  "ignore = [",
  '  # RUSTSEC-2026-0001 — reachable only as target_os = "linux"; ships Windows msi only.',
  "  # no published fix exists; Review: 2027-01-31.",
  '  "RUSTSEC-2026-0001",',
  "]",
].join("\n");

const bare = ["[advisories]", "ignore = [", '  "RUSTSEC-2026-0001",', "]"].join("\n");

describe("the rationale check catches an unargued waiver (negative control)", () => {
  it("accepts an argued entry", () => {
    const parsed = parseAuditConfig(argued);
    expect(parsed.ids).toEqual(["RUSTSEC-2026-0001"]);
    expect(rationaleProblems(parsed.ids, parsed.ignoredBlock)).toEqual([]);
  });

  it("flags a bare id as missing its reason, reachability, fix argument and review date", () => {
    const parsed = parseAuditConfig(bare);
    expect(parsed.ids).toEqual(["RUSTSEC-2026-0001"]);
    const problems = rationaleProblems(parsed.ids, parsed.ignoredBlock);
    expect(problems).toContain("RUSTSEC-2026-0001: no reachability argument");
    expect(problems).toContain("RUSTSEC-2026-0001: no reason the fix does not exist");
    expect(problems).toContain("RUSTSEC-2026-0001: no review date");
    expect(problems).toContain("RUSTSEC-2026-0001: does not state the shipped platform");
  });
});

describe("the parser catches a widened gate (negative control)", () => {
  const widened = `[advisories]\nignore = [\n  "RUSTSEC-2026-0001",\n  "RUSTSEC-2026-9999",\n]\n`;

  it("sees a second id", () => {
    expect(parseAuditConfig(widened).ids).toEqual(["RUSTSEC-2026-0001", "RUSTSEC-2026-9999"]);
  });

  it("would fail the equality assertion above", () => {
    expect(parseAuditConfig(widened).ids).not.toEqual([...ALLOWED_IGNORES]);
  });

  it("sees an empty list as empty rather than as an error", () => {
    expect(parseAuditConfig(`[advisories]\nignore = [\n]\n`).ids).toEqual([]);
  });
});
