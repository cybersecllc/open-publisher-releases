#!/usr/bin/env node
/**
 * Gate check: did this milestone record what it taught?
 *
 * Node equivalent of `scripts/check-lessons-touched.sh` (issue #53 Part A), so the check also runs
 * on Windows where bash is not a supported CI dependency. Same exit semantics as the bash script:
 *
 *   exit 0 — docs/LESSONS.md changed since the base ref (or `git diff` says it differs)
 *   exit 1 — base ref missing, or docs/LESSONS.md is unchanged
 *
 * Usage: node scripts/check-lessons-touched.mjs [base-ref]      (default: origin/main)
 *
 * A milestone gate is not complete until docs/LESSONS.md either changed or an explicit "nothing
 * new" note was added to it on this branch. This turns "update the lessons" from a checkbox nobody
 * reads into a command that exits non-zero.
 */
import { spawnSync } from "node:child_process";

const BASE = process.argv[2] ?? "origin/main";

/** Runs git, capturing output; returns its exit status plus stdout/stderr as text. */
function git(args) {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.error !== undefined) {
    console.error(`FAIL: could not run git (${result.error.message})`);
    process.exit(1);
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

const baseExists = git(["rev-parse", "--verify", "--quiet", BASE]);
if (baseExists.status !== 0) {
  console.error(`FAIL: base ref '${BASE}' not found — fetch it first (git fetch origin)`);
  process.exit(1);
}

// `git diff --quiet` exits 1 when there are differences, >1 on error (matching the bash script's
// `set -euo pipefail` + `if git diff --quiet`).
const diff = git(["diff", "--quiet", `${BASE}...HEAD`, "--", "docs/LESSONS.md"]);
if (diff.status === 0) {
  console.log(`FAIL: docs/LESSONS.md is unchanged since ${BASE}.`);
  console.log(
    "A gate must record what the milestone taught. Add a rule with its evidence, or add:",
  );
  console.log("  ## <milestone> — nothing new");
  process.exit(1);
}
if (diff.status !== 1) {
  console.error(`FAIL: git diff failed for ${BASE}...HEAD (exit ${diff.status})`);
  if (diff.stderr.trim() !== "") console.error(diff.stderr.trim());
  process.exit(1);
}

console.log(`OK: docs/LESSONS.md changed since ${BASE}`);
const stat = git(["diff", "--stat", `${BASE}...HEAD`, "--", "docs/LESSONS.md"]);
process.stdout.write(stat.stdout);
process.exit(stat.status === 0 ? 0 : 1);
