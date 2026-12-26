/**
 * Emits the layout engine's runtime sources as plain JavaScript into a temp work dir, so a bare
 * `node` child process can import the real algorithm without a bundler and without a build step.
 *
 * The child is a self-contained bundle of transpiled modules, not a package install: every bare
 * workspace specifier that survives transpilation has to be pointed at an emitted file. Anything
 * missed here surfaces as `ERR_UNKNOWN_FILE_EXTENSION: ... .ts`, because the child then asks node
 * to load TypeScript source directly.
 *
 * **Maintenance rule:** any new cross-package runtime import reachable from `layoutDocument` (a new
 * `import { x } from "@opub/..."`, in `packages/layout/src` or in a package it pulls in) must be
 * added to {@link SPECIFIER_REWRITES}, with its package transpiled into its own subdirectory like
 * core below. Do not "fix" a failure here by widening the performance budget: the guard exists to
 * measure the real engine, and the budget is a product decision.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, "..", "src");

/** Layout modules the engine needs at runtime, in dependency order. */
export const LAYOUT_RUNTIME_SOURCES = [
  path.join(srcDir, "measure.ts"),
  path.join(srcDir, "styles.ts"),
  path.join(srcDir, "linebreak.ts"),
  path.join(srcDir, "tokens.ts"),
  path.join(srcDir, "decorate.ts"),
  path.join(srcDir, "wrap.ts"),
  path.join(srcDir, "text.ts"),
  path.join(srcDir, "layout.ts"),
  path.resolve(here, "..", "..", "templates", "src", "fontRegistry.ts"),
  // The calibration reference workload the child times before the guarded runs (perfReference.ts).
  path.resolve(here, "..", "..", "templates", "test", "perfReference.ts"),
  path.resolve(here, "..", "..", "templates", "src", "fonts.ts"),
];

/**
 * `packages/core/src` is emitted into the work dir's own `core/` subdirectory: both packages have
 * a `src/index.ts` (and `styles.ts`, `units.ts`, ...), so one flat directory would let one
 * package's module overwrite the other's. Core's intra-package imports are already sibling-relative
 * (`./schema.js`), so emitting it flat into `core/` keeps them valid without further rewriting.
 */
const CORE_SRC_DIR = path.resolve(here, "..", "..", "core", "src");
const CORE_OUT_SUBDIR = "core";

/** Cross-package runtime imports, mapped to their emitted location inside the work dir. */
const SPECIFIER_REWRITES: readonly { specifier: string; replacement: string }[] = [
  { specifier: "@opub/templates", replacement: "./fontRegistry.js" },
  { specifier: "@opub/core", replacement: `./${CORE_OUT_SUBDIR}/index.js` },
];

/** Transpiles `sources` into `outDir`, rewriting the cross-package specifiers above. */
/**
 * The ESM entry a package would load, taken from its manifest, or `null` when it declares none.
 * Only the shapes core's dependencies actually use are handled (a string `main`/`module`, or
 * `exports["."]` as a string or as `{ import }` / `{ default }`); anything else is skipped rather
 * than guessed at.
 */
function resolvePackageEntry(
  pkgDir: string,
  manifest: { exports?: unknown; main?: string; module?: string },
): string | null {
  const fromExports = (value: unknown): string | null => {
    if (typeof value === "string") return value;
    if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>;
      const dot = record["."];
      if (dot !== undefined) return fromExports(dot);
      for (const key of ["import", "module", "default", "require"]) {
        const candidate = record[key];
        if (typeof candidate === "string") return candidate;
      }
    }
    return null;
  };

  const relative = manifest.exports !== undefined ? fromExports(manifest.exports) : null;
  const chosen = relative ?? manifest.module ?? manifest.main ?? null;
  return chosen === null ? null : path.resolve(pkgDir, chosen);
}

async function emitModules(sources: readonly string[], outDir: string): Promise<void> {
  await mkdir(outDir, { recursive: true });
  for (const source of sources) {
    const text = await readFile(source, "utf8");
    const output = ts.transpileModule(text, {
      fileName: source,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        isolatedModules: true,
      },
    });
    let code = output.outputText;
    for (const { specifier, replacement } of SPECIFIER_REWRITES) {
      // The transpiler preserves the author's quote style, so match either.
      code = code.replaceAll(`"${specifier}"`, `"${replacement}"`);
      code = code.replaceAll(`'${specifier}'`, `'${replacement}'`);
    }
    await writeFile(path.join(outDir, `${path.basename(source, ".ts")}.js`), code, "utf8");
  }
}

/**
 * Writes the layout runtime, plus every non-test core module it reaches through `@opub/core`, into
 * `workDir`. The caller writes its own entry program beside them.
 */
export async function emitLayoutRuntime(workDir: string): Promise<void> {
  await mkdir(workDir, { recursive: true });
  await emitModules(LAYOUT_RUNTIME_SOURCES, workDir);

  const coreOutDir = path.join(workDir, CORE_OUT_SUBDIR);
  const coreSources = (await readdir(CORE_SRC_DIR))
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .sort()
    .map((name) => path.join(CORE_SRC_DIR, name));
  await emitModules(coreSources, coreOutDir);

  // `core/index.js` reaches for zod/immer/fflate, which pnpm links under packages/core/node_modules
  // only, so node needs a node_modules beside the emitted copy to resolve them.
  //
  // It must be a real directory of re-export shims, NOT a symlink to core's node_modules: the Windows
  // runners execute as NetworkService, which lacks SeCreateSymbolicLinkPrivilege, and the symlink
  // died with "EPERM: operation not permitted, symlink" (WinCI #146 on PR #92). Each dependency gets
  // a one-line ESM shim that re-exports the real package by its resolved path, which node follows
  // without any privilege.
  const coreDeps = path.resolve(CORE_SRC_DIR, "..", "node_modules");
  const depsDir = path.join(coreOutDir, "node_modules");
  await rm(depsDir, { recursive: true, force: true });
  await mkdir(depsDir, { recursive: true });
  for (const entry of await readdir(coreDeps)) {
    if (entry.startsWith(".")) continue;
    const pkgDir = path.join(coreDeps, entry);
    const manifestPath = path.join(pkgDir, "package.json");
    let manifest: { exports?: unknown; main?: string; module?: string };
    try {
      manifest = JSON.parse(await readFile(manifestPath, "utf8")) as typeof manifest;
    } catch {
      continue; // not a package (or a scoped dir, handled below)
    }
    const entryPoint = resolvePackageEntry(pkgDir, manifest);
    if (entryPoint === null) continue;
    await mkdir(path.join(depsDir, entry), { recursive: true });
    await writeFile(
      path.join(depsDir, entry, "package.json"),
      JSON.stringify({ name: entry, type: "module", main: "index.js" }),
      "utf8",
    );
    await writeFile(
      path.join(depsDir, entry, "index.js"),
      `export * from ${JSON.stringify(pathToFileURL(entryPoint).href)};\n`,
      "utf8",
    );
  }
}
