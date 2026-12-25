import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Cross-platform script guard (issue #53 Part A).
 *
 * Every workspace `package.json` script CI runs must work in a native Windows shell (`cmd.exe`
 * or `pwsh`) with no Git Bash in the loop. A script that shells out to `bash`/`sh`, runs a `.sh`
 * file, uses a POSIX `VAR=x cmd` prefix, chains commands with `;`, or calls `rm -rf` silently
 * works only on Linux — the failure shows up later, on the Windows runner, not here.
 *
 * The test names the package file, the script and the offending form so the fix is obvious.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface WorkspacePackage {
  /** Repo-relative path, so failure messages point at a file that exists. */
  file: string;
  scripts: Record<string, string>;
}

/** POSIX shells that Windows does not ship (Git Bash is not a supported CI dependency). */
const SHELL_RE = /(?:^|[\s"'=(|&;])(?:bash|sh|zsh|dash|fish|ksh)(?=\s|$)/;
/** A `.sh` script is bash-only by definition. */
const SH_FILE_RE = /\.sh\b/;
/** `VAR=value cmd` — leading assignment prefix; Windows shells parse it as a command name. */
const ENV_PREFIX_RE = /(?:^|&&|\|\||[;|]\s*)\s*[A-Z_][A-Z0-9_]*=[^\s]*\s+\S/;
/** `;` command chaining — cmd.exe and pwsh both read it as an argument separator, not a separator. */
const CHAIN_RE = /;/;
/** `rm -rf` / `rm -fr` — not present on Windows. */
const RM_RE = /\brm\s+-[a-zA-Z]*[rf]/;

/** Every reason `body` cannot run in a default Windows shell; empty means cross-platform. */
function scriptProblems(body: string): string[] {
  const found: string[] = [];
  if (SHELL_RE.test(body)) found.push("invokes a POSIX shell (bash/sh/zsh/dash/fish/ksh)");
  if (SH_FILE_RE.test(body)) found.push("runs a .sh file");
  if (ENV_PREFIX_RE.test(body)) found.push("uses a POSIX `VAR=x cmd` environment prefix");
  if (CHAIN_RE.test(body)) found.push("uses `;` command chaining (use `&&` or separate scripts)");
  if (RM_RE.test(body)) found.push("uses `rm -rf` (absent from cmd.exe and pwsh)");
  return found;
}

/** Root package plus every `packages/*` and `apps/*` workspace package. */
async function workspacePackages(): Promise<WorkspacePackage[]> {
  const files = [path.join(root, "package.json")];
  for (const group of ["packages", "apps"]) {
    const entries = await readdir(path.join(root, group), { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) files.push(path.join(root, group, entry.name, "package.json"));
    }
  }

  const packages: WorkspacePackage[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue; // a directory under packages/ or apps/ that is not a workspace package
    }
    const pkg = JSON.parse(text) as { scripts?: Record<string, string> };
    packages.push({ file: path.relative(root, file), scripts: pkg.scripts ?? {} });
  }
  return packages;
}

describe("workspace scripts are cross-platform", () => {
  it("no package.json script needs a POSIX shell", async () => {
    const violations: string[] = [];
    for (const pkg of await workspacePackages()) {
      for (const [name, body] of Object.entries(pkg.scripts)) {
        for (const problem of scriptProblems(body)) {
          violations.push(`${pkg.file} -> "${name}": ${problem} — ${JSON.stringify(body)}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("detects each shell-specific form the guard exists to catch", () => {
    const shellSpecific = [
      "bash scripts/x.sh",
      "sh -c 'echo hi'",
      "./scripts/x.sh",
      "node scripts/x.mjs && ./scripts/y.sh",
      "FOO=1 vite build",
      "NODE_ENV=test vitest run",
      "tsc --noEmit ; eslint .",
      "rm -rf dist",
      "rm -fr coverage",
    ];
    for (const body of shellSpecific) {
      expect(scriptProblems(body), body).not.toEqual([]);
    }

    const crossPlatform = [
      "tsc -p tsconfig.json --noEmit",
      "eslint .",
      "prettier --check .",
      "vitest run",
      "playwright test",
      "node scripts/verify-fonts.mjs",
      "pnpm --filter @opub/web build",
      "pnpm --filter @opub/web dev --host 127.0.0.1",
      "pnpm exec playwright install chromium",
    ];
    for (const body of crossPlatform) {
      expect(scriptProblems(body), body).toEqual([]);
    }
  });
});
