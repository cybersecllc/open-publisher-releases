/**
 * The cargo-audit ignore list is a hole in a gate that otherwise says "every vulnerability blocks".
 * A hole is acceptable only while it is exactly one entry, argued, dated, and re-checked — so this
 * test pins the list rather than trusting a comment beside it.
 *
 * Why each assertion exists:
 * - an ignore with no reason is a silent waiver, so the reason must name the advisory and say why
 *   the crate is unreachable;
 * - an ignore with no review date never gets re-examined;
 * - a second ignore means someone widened the gate without a decision, which is the failure this
 *   file exists to prevent.
 *
 * Negative controls are exercised at the bottom against parsed strings, not the file on disk.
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

/** Advisories this project has decided, in writing, that it can live with. */
export const ALLOWED_IGNORES = ["RUSTSEC-2026-0724"] as const;

const text = readFileSync(CONFIG_PATH, "utf8");
const { ids, ignoredBlock } = parseAuditConfig(text);

describe("cargo-audit ignores are a bounded, argued list", () => {
  it("reads the config the CI job actually reads", () => {
    // The workflow invokes `cargo audit --file apps/desktop/src-tauri/Cargo.lock` from the repo
    // root, and cargo-audit looks for `.cargo/audit.toml` there. Proved by running that exact
    // command locally on 2026-12-27: with the file the job exits 0, without it exits 1.
    expect(text).toContain("[advisories]");
    expect(ids.length).toBeGreaterThan(0);
  });

  it("ignores exactly the advisories the project has decided on, no more", () => {
    expect(ids).toEqual([...ALLOWED_IGNORES]);
  });

  it.each(ids)("%s carries a reason, a reachability argument and a review date", (id) => {
    expect(ignoredBlock).toContain(id);
    // Why the crate cannot reach a shipped artifact.
    expect(ignoredBlock).toMatch(/target_os = "linux"|Linux/);
    // Why the usual fix does not exist.
    expect(ignoredBlock).toMatch(/no published|pins? `\^5|patch\.crates-io/);
    // When to look again.
    expect(ignoredBlock).toMatch(/Review:.*\d{4}-\d{2}-\d{2}/);
  });

  it("states the shipped platform so the argument can be falsified", () => {
    expect(ignoredBlock).toMatch(/msi/i);
    expect(ignoredBlock).toMatch(/Windows/i);
  });
});

describe("the parser catches a widened gate (negative control)", () => {
  const widened = `[advisories]\nignore = [\n  "RUSTSEC-2026-0724",\n  "RUSTSEC-2026-9999",\n]\n`;

  it("sees a second id", () => {
    expect(parseAuditConfig(widened).ids).toEqual(["RUSTSEC-2026-0724", "RUSTSEC-2026-9999"]);
  });

  it("would fail the equality assertion above", () => {
    expect(parseAuditConfig(widened).ids).not.toEqual([...ALLOWED_IGNORES]);
  });

  it("sees an empty list as empty rather than as an error", () => {
    expect(parseAuditConfig(`[advisories]\nignore = [\n]\n`).ids).toEqual([]);
  });
});
