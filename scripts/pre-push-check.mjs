#!/usr/bin/env node
/**
 * Local pre-push gate: run the cheap checks CI enforces before you push (issue #157).
 *
 * Why this exists: every Linux CI failure in the 2026-12-22 audit window (12/12) and 12/13 on
 * Windows were local pre-push misses — format, typecheck and unit tests — plus 33 cancelled runs
 * from immediate follow-up pushes. One local run costs seconds; a red CI run costs a runner for
 * every parallel builder lane and hides the real failure behind a formatting diff.
 *
 * The default lane mirrors the three steps that actually broke, in CI order:
 *   pnpm format:check   (.github/workflows/ci.yml "Format check")
 *   pnpm typecheck      (.github/workflows/ci.yml "Typecheck")
 *   pnpm test           (.github/workflows/ci.yml "Unit tests")
 *
 * `--full` adds the remaining cheap-but-slower steps (fonts:verify, lint, build). The supply-chain
 * lanes (audit, gitleaks, semgrep) and Playwright are deliberately not run here: they need tools
 * this repo does not vendor or a browser, so CI is the only honest place for them.
 *
 * Preflight (advisory, never fails the gate) reports the two shapes of "finished but not pushed":
 * a dirty working tree and a branch with no upstream. Both are warnings so the gate stays usable
 * mid-edit; CI cannot fix either, and a builder that stops after a green gate still has to push.
 *
 * Usage:
 *   node scripts/pre-push-check.mjs              # format:check, typecheck, test
 *   node scripts/pre-push-check.mjs --full       # + fonts:verify, lint, build
 *   node scripts/pre-push-check.mjs --list       # machine-readable gate list (JSON), runs nothing
 *   node scripts/pre-push-check.mjs --dry-run    # print the commands, run nothing
 *   node scripts/pre-push-check.mjs --preflight  # git state as JSON, runs nothing
 *
 * Exit codes: 0 every gate passed, 1 a gate failed (or a gate could not be started).
 * Plain Node ESM, repo-root relative, no shell syntax — it must work on Linux and Windows alike.
 */
import { spawnSync } from "node:child_process";

/** One CI step this gate reproduces. `script` is a root package.json script name. */
const GATE = {
  FONTS: { name: "fonts", script: "fonts:verify", ciStep: "Verify bundled font binaries" },
  LINT: { name: "lint", script: "lint", ciStep: "Lint" },
  FORMAT: { name: "format", script: "format:check", ciStep: "Format check" },
  TYPES: { name: "types", script: "typecheck", ciStep: "Typecheck" },
  UNIT: { name: "unit", script: "test", ciStep: "Unit tests" },
  BUILD: { name: "build", script: "build", ciStep: "Build web app" },
};

/** The lane that catches the failures the audit saw; ordered as CI runs them. */
const DEFAULT_GATES = [GATE.FORMAT, GATE.TYPES, GATE.UNIT];
/** Everything cheap enough to run locally, still in CI order. */
const FULL_GATES = [GATE.FONTS, GATE.TYPES, GATE.LINT, GATE.FORMAT, GATE.UNIT, GATE.BUILD];

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);

/** Runs a command with inherited stdio; returns its exit status (1 if it could not start). */
function run(command, args) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    // Windows exposes pnpm as pnpm.cmd; going through the shell is what makes one code path work.
    shell: process.platform === "win32",
  });
  if (result.error !== undefined) {
    console.error(`FAIL: could not start ${command} (${result.error.message})`);
    return 1;
  }
  return result.status ?? 1;
}

/** Captures stdout of a command without echoing it (used for the read-only git probes). */
function capture(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return {
    status: result.status ?? 1,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

/** Git state that CI cannot repair: uncommitted work, and a branch git cannot push. */
function preflight() {
  const status = capture("git", ["status", "--porcelain"]);
  const upstream = capture("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  const branch = capture("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  return {
    branch: branch.status === 0 ? branch.stdout : null,
    clean: status.status === 0 && status.stdout === "",
    dirtyFiles: status.stdout === "" ? [] : status.stdout.split("\n"),
    upstream: upstream.status === 0 ? upstream.stdout : null,
  };
}

/** Advisory banner. A green gate on an unpushed branch is the failure mode this reports. */
function reportPreflight(state) {
  if (!state.clean) {
    console.warn(
      `WARN: ${state.dirtyFiles.length} uncommitted path(s) - CI will test none of them:`,
    );
    for (const line of state.dirtyFiles.slice(0, 10)) console.warn(`  ${line}`);
    if (state.dirtyFiles.length > 10)
      console.warn(`  ... and ${state.dirtyFiles.length - 10} more`);
  }
  if (state.upstream === null) {
    console.warn(
      `WARN: branch '${state.branch ?? "?"}' has no upstream - 'git push' needs -u origin ${state.branch ?? "<branch>"}`,
    );
  }
}

const selected = has("--full") ? FULL_GATES : DEFAULT_GATES;

if (has("--list")) {
  console.log(
    JSON.stringify(
      {
        default: DEFAULT_GATES.map((g) => ({ name: g.name, script: g.script, ciStep: g.ciStep })),
        full: FULL_GATES.map((g) => ({ name: g.name, script: g.script, ciStep: g.ciStep })),
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

if (has("--preflight")) {
  console.log(JSON.stringify(preflight(), null, 2));
  process.exit(0);
}

console.log(`Pre-push gate: ${selected.map((g) => g.script).join(", ")}`);
reportPreflight(preflight());

if (has("--dry-run")) {
  for (const gate of selected)
    console.log(`  would run: pnpm ${gate.script}   (CI: ${gate.ciStep})`);
  process.exit(0);
}

const failures = [];
for (const gate of selected) {
  console.log(`\n=== pnpm ${gate.script}   (CI step: ${gate.ciStep}) ===`);
  const started = Date.now();
  const status = run("pnpm", [gate.script]);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (status !== 0) {
    failures.push(gate);
    console.error(`FAIL: pnpm ${gate.script} exited ${status} after ${seconds}s`);
    // Fail fast: a later gate on a broken tree produces a second, unrelated-looking failure.
    break;
  }
  console.log(`ok: pnpm ${gate.script} passed in ${seconds}s`);
}

if (failures.length > 0) {
  console.error(
    `\nPre-push gate FAILED at 'pnpm ${failures[0].script}'. Fix it and rerun before pushing;`,
  );
  console.error("CI would stop at the same step and hold a runner while it does.");
  process.exit(1);
}

console.log("\nPre-push gate passed. Remember to commit and push, then open the PR.");
