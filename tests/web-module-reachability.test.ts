/**
 * Static guard for GUARDS row 40: a module that is written is not a module that is imported.
 *
 * The failure class this test removes is a finished component — often with its own unit tests —
 * committed but never wired into an entry point. The suite stays green, the module builds, and the
 * feature is dead in the product. This test walks every module under `apps/web/src` and
 * `packages/*\/src`, follows import/export-from specifiers (and dynamic `import()`) with the
 * TypeScript compiler API, resolves relative paths plus the `@opub/*` aliases declared in
 * `tsconfig.json` paths, and fails naming every module that is not reachable from an entry point.
 *
 * Roots are `apps/web/src/main.tsx` and every package public entry declared in its `package.json`
 * (`exports`, including subpath exports such as `@opub/pdf/raster`, and `main`).
 *
 * What this proves is narrower than row 40's whole lesson: a source reference proves the module is
 * wired into a graph, not that it renders at the right moment in the browser. That half stays
 * process and the E2E locator set.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SKIP_DIRS = new Set(["node_modules", "dist", "__artifacts__", ".git"]);
const SOURCE_RE = /\.(ts|tsx)$/;
const TEST_RE = /\.test\.tsx?$/;

/**
 * Modules that are deliberately absent from the import graph, each with a one-line reason.
 * An entry must name a real file that is actually unreachable — stale exemptions fail the test.
 */
const ALLOWLIST: ReadonlyMap<string, string> = new Map([
  [
    "apps/web/src/vite-env.d.ts",
    "Vite ambient client type declarations (reference-only), not imported by application code",
  ],
]);

/** `tsconfig.json` `compilerOptions.paths`, following `extends` for a shared base config. */
async function loadPathAliases(configFile: string): Promise<Record<string, string[]>> {
  let text: string;
  try {
    text = await readFile(configFile, "utf8");
  } catch {
    return {};
  }
  const parsed = ts.parseConfigFileTextToJson(configFile, text);
  if (parsed.error !== undefined) {
    throw new Error(
      `cannot parse ${configFile}: ${ts.flattenDiagnosticMessageText(parsed.error.messageText, "\n")}`,
    );
  }
  const config = (parsed.config ?? {}) as {
    extends?: string;
    compilerOptions?: { paths?: Record<string, string[]> };
  };
  let inherited: Record<string, string[]> = {};
  if (typeof config.extends === "string" && config.extends.startsWith(".")) {
    let parent = path.resolve(path.dirname(configFile), config.extends);
    if (!parent.endsWith(".json")) parent = `${parent}.json`;
    inherited = await loadPathAliases(parent);
  }
  return { ...inherited, ...(config.compilerOptions?.paths ?? {}) };
}

/** Every module specifier written by static imports, export-from, `import = require` or `import()`. */
export function collectModuleSpecifiers(file: string, sourceText: string): string[] {
  const sourceFile = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const specifiers: string[] = [];
  const add = (node: ts.Node | undefined): void => {
    if (node !== undefined && ts.isStringLiteralLike(node)) specifiers.push(node.text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      add(node.moduleReference.expression);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0
    ) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return specifiers;
}

/** Candidate module files for a base path, in resolution order (`index.ts` for directories). */
function candidatesFor(base: string): string[] {
  const candidates: string[] = [];
  // TypeScript ESM sources write `./App.js` for `App.tsx`; strip the emitted extension and try
  // the source extensions, then the explicit path, then directory indexes.
  const withoutJs = base.replace(/\.(js|jsx|mjs|cjs)$/, "");
  candidates.push(`${withoutJs}.ts`, `${withoutJs}.tsx`, `${withoutJs}.d.ts`);
  if (SOURCE_RE.test(base)) candidates.push(base);
  candidates.push(path.join(base, "index.ts"), path.join(base, "index.tsx"));
  return candidates;
}

/**
 * Resolve one specifier from `fromFile` to a repo-root-relative source file in `known`, or `null`
 * when it is an external package or does not land on a scanned module.
 */
export function resolveSpecifier(
  fromFile: string,
  specifier: string,
  aliases: Readonly<Record<string, string[]>>,
  known: ReadonlySet<string>,
): string | null {
  const pick = (base: string): string | null => {
    for (const candidate of candidatesFor(base)) {
      const relative = path.relative(root, candidate).split(path.sep).join("/");
      if (known.has(relative)) return relative;
    }
    return null;
  };

  if (specifier.startsWith(".")) {
    return pick(path.resolve(root, path.dirname(fromFile), specifier));
  }

  for (const [pattern, targets] of Object.entries(aliases)) {
    let matched: string | null = null;
    if (pattern.includes("*")) {
      const [prefix, suffix] = pattern.split("*") as [string, string];
      if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
        matched = specifier.slice(prefix.length, specifier.length - suffix.length);
      }
    } else if (specifier === pattern) {
      matched = "";
    }
    if (matched === null) continue;
    for (const target of targets) {
      const substituted = target.replace("*", matched);
      const resolved = pick(path.resolve(root, substituted));
      if (resolved !== null) return resolved;
    }
  }
  return null;
}

/** Source modules under `apps/web/src` and `packages/*\/src`, excluding test files. */
async function sourceModules(): Promise<string[]> {
  const found: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(path.join(root, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(child);
        continue;
      }
      if (SOURCE_RE.test(entry.name) && !TEST_RE.test(entry.name)) found.push(child);
    }
  };
  await walk("apps/web/src");
  const packages = await readdir(path.join(root, "packages"), { withFileTypes: true });
  for (const entry of packages) {
    if (entry.isDirectory()) await walk(path.posix.join("packages", entry.name, "src"));
  }
  return found.sort();
}

/** String entry paths declared in a package.json `exports` field (including subpaths). */
function exportTargets(exports: unknown): string[] {
  if (typeof exports === "string") return [exports];
  if (exports === null || typeof exports !== "object") return [];
  const targets: string[] = [];
  for (const value of Object.values(exports as Record<string, unknown>)) {
    targets.push(...exportTargets(value));
  }
  return targets;
}

/** Entry roots: `apps/web/src/main.tsx` plus every package public entry (`exports`, `main`). */
async function entryRoots(known: ReadonlySet<string>): Promise<string[]> {
  const roots = ["apps/web/src/main.tsx"];
  const packages = await readdir(path.join(root, "packages"), { withFileTypes: true });
  for (const entry of packages) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(root, "packages", entry.name, "package.json");
    let manifest: { exports?: unknown; main?: string };
    try {
      manifest = JSON.parse(await readFile(manifestPath, "utf8")) as typeof manifest;
    } catch {
      continue;
    }
    const declared = [...exportTargets(manifest.exports)];
    if (typeof manifest.main === "string") declared.push(manifest.main);
    for (const target of declared) {
      // Non-source export targets (e.g. `./fonts/*`) are not modules; wildcards are skipped.
      if (target.includes("*")) continue;
      const relative = path.posix
        .normalize(path.posix.join("packages", entry.name, target))
        .replace(/^\.\//, "");
      if (known.has(relative)) roots.push(relative);
    }
  }
  return [...new Set(roots)];
}

interface Reachability {
  readonly modules: string[];
  readonly roots: string[];
  readonly unreachable: string[];
}

/** Walk every source module and return those not reachable from any entry root. */
async function scanReachability(): Promise<Reachability> {
  const modules = await sourceModules();
  const known = new Set(modules);
  const aliases = await loadPathAliases(path.join(root, "tsconfig.json"));
  const roots = await entryRoots(known);
  const missingRoots = roots.filter((entry) => !known.has(entry));
  if (missingRoots.length > 0) {
    throw new Error(`entry roots not found among scanned modules: ${missingRoots.join(", ")}`);
  }

  const reached = new Set<string>(roots);
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.shift()!;
    const source = await readFile(path.join(root, file), "utf8");
    for (const specifier of collectModuleSpecifiers(file, source)) {
      const resolved = resolveSpecifier(file, specifier, aliases, known);
      if (resolved !== null && !reached.has(resolved)) {
        reached.add(resolved);
        queue.push(resolved);
      }
    }
  }
  const unreachable = modules.filter((file) => !reached.has(file) && !ALLOWLIST.has(file));
  return { modules, roots, unreachable };
}

describe("web module reachability (GUARDS row 40)", () => {
  it("collects static imports, export-from, side-effect imports and dynamic import()", () => {
    const source = [
      'import { a } from "./a";',
      'import "./side-effect";',
      'export { b } from "./b";',
      'export * from "./c";',
      'const lazy = import("./lazy");',
      'import type { T } from "./types";',
      'import { name } from "@opub/core";',
    ].join("\n");
    expect(collectModuleSpecifiers("fixture.tsx", source)).toEqual([
      "./a",
      "./side-effect",
      "./b",
      "./c",
      "./lazy",
      "./types",
      "@opub/core",
    ]);
  });

  it("resolves relative paths, directory index modules and @opub aliases", () => {
    const known = new Set([
      "apps/web/src/components/Widget.tsx",
      "apps/web/src/lib",
      "apps/web/src/lib/index.ts",
      "packages/pdf/src/raster.ts",
    ]);
    const aliases = { "@opub/pdf/raster": ["./packages/pdf/src/raster.ts"] };
    expect(resolveSpecifier("apps/web/src/App.tsx", "./components/Widget", aliases, known)).toBe(
      "apps/web/src/components/Widget.tsx",
    );
    expect(resolveSpecifier("apps/web/src/App.tsx", "./lib", aliases, known)).toBe(
      "apps/web/src/lib/index.ts",
    );
    expect(resolveSpecifier("apps/web/src/App.tsx", "@opub/pdf/raster", aliases, known)).toBe(
      "packages/pdf/src/raster.ts",
    );
    expect(resolveSpecifier("apps/web/src/App.tsx", "react", aliases, known)).toBeNull();
  });

  it("allowlist names existing modules and carries a reason for each", async () => {
    const modules = new Set(await sourceModules());
    for (const [file, reason] of ALLOWLIST) {
      expect(modules.has(file), `allowlist entry ${file} is not a scanned module`).toBe(true);
      expect(
        reason.trim().length,
        `allowlist entry ${file} needs a one-line reason`,
      ).toBeGreaterThan(0);
    }
  });

  // Repository scan: enumerates every source module and parses each with the TypeScript AST, so
  // it declares its own ceiling (GUARDS row 86).
  it(
    "every module under apps/web/src and packages/*/src is imported from an entry point",
    { timeout: 60_000 },
    async () => {
      const { modules, roots, unreachable } = await scanReachability();
      expect(
        modules.length,
        "no source modules discovered — the scan roots are wrong",
      ).toBeGreaterThan(0);
      expect(roots, "no entry roots discovered — package entry resolution is wrong").toContain(
        "apps/web/src/main.tsx",
      );
      expect(
        unreachable.sort(),
        "module(s) not imported by any entry point — wire them in or delete them (GUARDS row 40)",
      ).toEqual([]);
    },
  );
});
