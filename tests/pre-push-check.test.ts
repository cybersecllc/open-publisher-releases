import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Pre-push gate contract (issue #157).
 *
 * The gate only earns its place if it (a) runs the same cheap checks CI runs, in CI order, (b) is
 * wired to a command a contributor can actually type, and (c) reports the two ways a branch can be
 * "done" yet unpushable — a dirty tree and a missing upstream. Each of those is asserted here
 * against the real script, so renaming a package script or reordering the gate breaks a test
 * instead of quietly narrowing the gate.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = path.join(root, "scripts", "pre-push-check.mjs");

interface Gate {
  name: string;
  script: string;
  ciStep: string;
}

/** Runs the gate script with `args`, returning stdout and the exit status. */
function gate(args: string[], cwd = root) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], { cwd, encoding: "utf8" });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

describe("pre-push gate", () => {
  it("lists the CI-mirrored gates in CI order", () => {
    const result = gate(["--list"]);
    expect(result.status, result.stderr).toBe(0);
    const lanes = JSON.parse(result.stdout) as { default: Gate[]; full: Gate[] };

    // The audit's 12/12 Linux failures were exactly these three; order matches ci.yml.
    expect(lanes.default.map((g) => g.script)).toEqual(["format:check", "typecheck", "test"]);

    const full = lanes.full.map((g) => g.script);
    expect(full).toEqual(["fonts:verify", "typecheck", "lint", "format:check", "test", "build"]);
    // Only additive: the default lane must be a subset of the full lane.
    for (const gate of lanes.default) expect(full).toContain(gate.script);
  });

  it("documents the command in CONTRIBUTING and registers it as a package script", async () => {
    const contributing = await readFile(path.join(root, "CONTRIBUTING.md"), "utf8");
    expect(contributing).toContain("node scripts/pre-push-check.mjs");

    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["pre-push"]).toBe("node scripts/pre-push-check.mjs");
  });

  it("reports a dirty tree and a branch with no upstream", async () => {
    const repo = await mkdtemp(path.join(tmpdir(), "opub-prepush-"));
    try {
      const git = (args: string[]) =>
        spawnSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });

      expect(git(["init", "-b", "main"]).status).toBe(0);
      await writeFile(path.join(repo, "a.txt"), "one\n");
      expect(git(["add", "a.txt"]).status).toBe(0);
      expect(
        git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]).status,
      ).toBe(0);

      const clean = JSON.parse(gate(["--preflight"], repo).stdout) as {
        clean: boolean;
        upstream: string | null;
        dirtyFiles: string[];
      };
      expect(clean.clean).toBe(true);
      // A fresh local branch has nothing to push to: the "finished with no remote branch" failure.
      expect(clean.upstream).toBeNull();

      await writeFile(path.join(repo, "a.txt"), "two\n");
      const dirty = JSON.parse(gate(["--preflight"], repo).stdout) as {
        clean: boolean;
        dirtyFiles: string[];
      };
      expect(dirty.clean).toBe(false);
      expect(dirty.dirtyFiles.join("\n")).toContain("a.txt");
    } finally {
      // The test runs the real gate in a throwaway repo; without this cleanup every `pnpm test`
      // leaves an `opub-prepush-*` git checkout behind in TMPDIR (measured: 61 accumulated).
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("dry-run prints the commands without executing them", () => {
    const result = gate(["--dry-run"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("pnpm format:check");
    expect(result.stdout).toContain("pnpm typecheck");
    expect(result.stdout).toContain("pnpm test");
    expect(result.stdout).not.toContain("passed in");
  });
});
