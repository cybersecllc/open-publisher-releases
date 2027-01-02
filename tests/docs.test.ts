import { readFile, readdir, stat } from "node:fs/promises";
import GithubSlugger from "github-slugger";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Documentation contract: docs resolve against the tree, every page is linked, and the README's
 * commands exist.
 *
 * A docs-only change can still be wrong — a command the README tells you to run may have been
 * renamed, a new document may never be linked, a `#section` link may point at a heading that was
 * reworded, or a page may only be reachable from a file nobody opens first. This test is the guard
 * for all four, and it fails naming the file and the offending token.
 *
 * Scope is **every markdown file in the tree**, not just `README.md` and `docs/`:
 * `CONTRIBUTING.md`, `apps/desktop/README.md`, the development repository's README page and
 * `packages/templates/fonts/README.md` are followed by contributors too, and until this test covered
 * them their links were unverified. There is no docs-site build in this repo, so "docs build/links
 * verified" means exactly this: the target file exists, the anchor names a real heading, and the
 * page is reachable from the README.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const LINK_RE = /\[[^\]]+\]\(([^)\s]+)\)/g;
const PNPM_RE = /\bpnpm\s+([a-z][a-z0-9:-]*)/g;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const FENCE_RE = /^\s*```/;

/**
 * Directories that hold installed or generated markdown, not documentation.
 *
 * `public` is here for one concrete false red: `apps/web/vite.config.ts` COPIES
 * `packages/templates/fonts` (including its `README.md`) into the development repository's fonts, which is
 * git-ignored. Any tree that has run the dev server or a build then carries a second copy of a
 * markdown file that is not documentation at that path, and the README-reachability rule failed on
 * it for the environment rather than for a broken link. Generated copies are never the authority -
 * `packages/templates/fonts/README.md` is, and it is still scanned.
 */
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "test-results",
  "graphify-out",
  "dist",
  "public",
  // Rust build output (the development repository's target). cargo/tauri write generated `.md` files
  // into `target/*/build/*/out/tauri-codegen-assets` on any runner that has built the desktop
  // shell — the Windows lane does — so scanning them made this test report three orphan docs that
  // exist only on that machine and never in the checkout (`#394` Windows unit job, 2026-12-24).
  "target",
]);

/**
 * Pages deliberately absent from the README index: `AGENTS.md` is the instruction file a fresh agent
 * is handed, not a page a contributor follows from the product readme.
 */
const NOT_IN_README_INDEX = new Set([
  "AGENTS.md",
  // Fixture provenance notices, not project documentation: `test/fixtures/pub/README.md` records the
  // origin and Apache-2.0 terms of the genuine `.pub` samples the importer is tested against.
  "packages/core/test/fixtures/pub/README.md",
]);

/** pnpm subcommands and flags that are not package scripts. */
const PNPM_BUILTINS = new Set([
  "install",
  "i",
  "add",
  "remove",
  "exec",
  "dlx",
  "run",
  "filter",
  "workspace",
  "list",
  "why",
  "outdated",
  "update",
  "publish",
  "pack",
  "store",
  "config",
  "init",
  "create",
  "deploy",
  "licenses",
  "audit",
  "approve-builds",
  "setup",
]);

/** Every markdown file in the tree, repo-root-relative, `/`-separated, sorted. */
async function markdownFiles(): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(path.join(root, dir), { withFileTypes: true });
    for (const entry of entries) {
      const relative = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(relative);
        continue;
      }
      if (entry.name.endsWith(".md")) found.push(relative);
    }
  };
  await walk(".");
  return found.sort();
}

/** Reads a repo-root-relative markdown file. */
function readMarkdown(relative: string): Promise<string> {
  return readFile(path.join(root, relative), "utf8");
}

interface RelativeLink {
  /** The file the link was written in, repo-root-relative. */
  readonly source: string;
  /** The target as written, fragment included. */
  readonly target: string;
  /** The target file, repo-root-relative. */
  readonly file: string;
  /** The `#fragment` without its `#`, or `null` when the link has none. */
  readonly fragment: string | null;
}

/**
 * The relative links a markdown file carries, resolved to repo-root-relative paths.
 *
 * Absolute URLs and `mailto:` are not filesystem claims. A same-page `#fragment` is kept, with the
 * source file as its target, so the anchor test can check it against that file's own headings.
 */
async function relativeLinks(source: string): Promise<RelativeLink[]> {
  const text = await readMarkdown(source);
  const links: RelativeLink[] = [];
  for (const match of text.matchAll(LINK_RE)) {
    const target = match[1] ?? "";
    if (/^(https?:|mailto:)/.test(target)) continue;
    const [filePart, ...rest] = target.split("#");
    const fragment = rest.length > 0 ? rest.join("#") : null;
    const file =
      filePart === undefined || filePart === ""
        ? source
        : path.posix.normalize(path.posix.join(path.posix.dirname(source), filePart));
    links.push({ source, target, file, fragment });
  }
  return links;
}

/**
 * The anchor ids GitHub generates for a page's headings, in document order.
 *
 * This used to be a hand-rolled approximation that collapsed runs of whitespace into one hyphen,
 * and that was wrong in the direction that hides bugs: GitHub's slugger replaces *each* space with a
 * hyphen and then de-duplicates repeats with `-1`. A heading written `## M11 — Hardening` therefore
 * anchors at `m11--hardening` (the em dash is punctuation and is dropped, leaving two spaces), so
 * the approximation blessed a `#m11-hardening` link that is dead on the rendered page. Use the same
 * library GitHub's markdown pipeline uses (`github-slugger`, a test-only devDependency) instead of a
 * second implementation of the rule.
 */
function headingSlugs(text: string): Set<string> {
  const slugs = new Set<string>();
  const slugger = new GithubSlugger();
  let fenced = false;
  for (const line of text.split("\n")) {
    if (FENCE_RE.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const match = HEADING_RE.exec(line);
    if (match !== null) slugs.add(slugger.slug(match[2] ?? ""));
  }
  return slugs;
}

/** Every package.json in the workspace, repo-root-relative. */
async function packageManifests(): Promise<string[]> {
  const manifests = ["package.json"];
  for (const group of ["apps", "packages"]) {
    for (const entry of await readdir(path.join(root, group), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = path.posix.join(group, entry.name, "package.json");
      try {
        await readFile(path.join(root, manifest));
        manifests.push(manifest);
      } catch {
        // A directory without a manifest is not a workspace package.
      }
    }
  }
  return manifests;
}

/**
 * The script names a documented command may refer to.
 *
 * `pnpm build:bundle` is a script of `apps/desktop`, not of the root, and `apps/desktop/README.md`
 * legitimately tells a reader to run it from there — so the contract is "this name is a script of
 * *some* workspace package", and the failure message names the file that quoted it.
 */
async function knownScripts(): Promise<Set<string>> {
  const scripts = new Set<string>();
  for (const manifest of await packageManifests()) {
    const pkg = JSON.parse(await readFile(path.join(root, manifest), "utf8")) as {
      scripts?: Record<string, string>;
    };
    for (const name of Object.keys(pkg.scripts ?? {})) scripts.add(name);
  }
  return scripts;
}

/** Matches a fenced code block, opening line through closing fence. */
const FENCE_BLOCK_RE = /^```[^\n]*\n[\s\S]*?^```/gm;
/** An inline code span on one line. */
const INLINE_CODE_RE = /`([^`\n]+)`/g;

/**
 * A token that claims to be a repo-root-relative path.
 *
 * Deliberately conservative, mirroring the external `doc_reference_audit.py` heuristic: it must
 * contain `/`, carry a code/doc suffix, start without `/`, `~` or `./`, and contain no whitespace,
 * glob character, colon (line number or URL scheme), backslash or ellipsis. Bare filenames,
 * extensions (`.opub`), identifiers (`LayoutResult.tables`), commands and URLs are not path claims.
 */
const PATH_TOKEN_RE = /^(?!\.{1,2}\/|\/|~)[A-Za-z0-9_.@-]+\/[A-Za-z0-9_.@/-]+[A-Za-z0-9_]$/;
const PATH_SUFFIXES = [
  ".py",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".json",
  ".yml",
  ".yaml",
  ".md",
  ".sh",
  ".html",
  ".toml",
  ".css",
  ".txt",
  ".conf",
  ".sql",
];
/** Paths that belong to another checkout or to a repository wiki, not this tree. */
const EXTERNAL_PATH_PREFIXES = ["wiki/", "knowledge-context/"];
/** Generated, installed or fixture-and-artifact trees a doc may name without them existing. */
const GENERATED_PATH_PREFIXES = [
  "node_modules/",
  "dist/",
  "target/",
  "apps/web/dist/",
  "apps/desktop/dist/",
  "packages/pdf/test/__artifacts__/",
  "test-data/",
  "graphify-out/",
];

function isRepoPathToken(token: string): boolean {
  if (token === "" || token.includes("://")) return false;
  if (/^(https?:|mailto:|www\.)/.test(token)) return false;
  if (!PATH_TOKEN_RE.test(token)) return false;
  if (!token.includes("/") || !PATH_SUFFIXES.some((suffix) => token.endsWith(suffix))) return false;
  if (
    [...EXTERNAL_PATH_PREFIXES, ...GENERATED_PATH_PREFIXES].some((prefix) =>
      token.startsWith(prefix),
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Every `pnpm <command>` token quoted in fenced blocks and inline code spans, with the file that
 * quoted it, across `files`.
 *
 * Commands live in fenced blocks OR in inline code spans — both are instructions, and prose
 * outside code ("the pnpm workspaces layout") is not a command at all. Each chunk is scanned
 * separately: joining them lets a trailing `pnpm` bleed into the first word of the next chunk
 * ("`pnpm` workspace with `packages/core`" parsed as `pnpm packages`).
 */
async function quotedPnpmCommands(
  files: readonly string[],
): Promise<{ command: string; file: string }[]> {
  const commands: { command: string; file: string }[] = [];
  for (const file of files) {
    const text = await readMarkdown(file);
    const chunks = [
      ...[...text.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].map((match) => match[1] ?? ""),
      ...[...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1] ?? ""),
    ];
    for (const chunk of chunks) {
      for (const match of chunk.matchAll(PNPM_RE)) {
        const command = match[1] ?? "";
        if (!PNPM_BUILTINS.has(command)) commands.push({ command, file });
      }
    }
  }
  return commands;
}

describe("documentation contract", () => {
  it("every relative link in every markdown file resolves", async () => {
    const files = await markdownFiles();
    const broken: string[] = [];
    for (const file of files) {
      for (const { source, target, file: resolved } of await relativeLinks(file)) {
        try {
          await readFile(path.join(root, resolved));
        } catch {
          broken.push(`${source} -> ${target}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it("every #fragment in a markdown link names a heading in its target", async () => {
    const files = await markdownFiles();
    const broken: string[] = [];
    for (const file of files) {
      for (const { source, target, file: resolved, fragment } of await relativeLinks(file)) {
        if (fragment === null || fragment === "") continue;
        // A fragment on a non-markdown target (a workflow, a script) is not a heading claim.
        if (!resolved.endsWith(".md")) continue;
        let text: string;
        try {
          text = await readMarkdown(resolved);
        } catch {
          continue; // a missing target is reported by the resolution test above
        }
        // The fragment is compared EXACTLY, not re-slugified: GitHub matches it against the
        // heading id byte for byte, so re-normalising it here (lowercasing, collapsing hyphens)
        // would bless a `#M11-Hardening` or `#m11-hardening` link that lands nowhere.
        let anchor: string;
        try {
          anchor = decodeURIComponent(fragment);
        } catch {
          anchor = fragment;
        }
        if (!headingSlugs(text).has(anchor)) {
          broken.push(`${source} -> ${target} (no heading anchored "${fragment}" in ${resolved})`);
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it("anchors a heading the way GitHub does, punctuation separators included", () => {
    // `## M11 — Hardening` is the shape that exposed the old hand-rolled slugger: the em dash is
    // punctuation and is dropped, and GitHub turns *each* space into a hyphen, so the real anchor is
    // `m11--hardening` — not the `m11-hardening` a whitespace-collapsing approximation produces.
    // Duplicated headings get GitHub's `-1` suffix, which is why the set is built with a Slugger.
    const slugs = headingSlugs("# Title\n\n## M11 — Hardening\n\n## Repeat\n\n## Repeat\n");
    expect([...slugs]).toEqual(["title", "m11--hardening", "repeat", "repeat-1"]);
  });

  it("every markdown file is reachable from the README", async () => {
    const files = new Set(await markdownFiles());
    const reached = new Set<string>(["README.md"]);
    const queue = ["README.md"];
    while (queue.length > 0) {
      const current = queue.pop()!;
      for (const { file } of await relativeLinks(current)) {
        if (!files.has(file) || reached.has(file)) continue;
        reached.add(file);
        queue.push(file);
      }
    }
    const orphans = [...files].filter(
      (file) => !reached.has(file) && !NOT_IN_README_INDEX.has(file),
    );
    expect(orphans).toEqual([]);
  });

  it("every document in docs/ has a README table row", async () => {
    const readme = await readMarkdown("README.md");
    const missing: string[] = [];
    for (const file of await markdownFiles()) {
      if (!file.startsWith("docs/")) continue;
      const name = path.basename(file);
      if (!readme.includes(`docs/${name}`)) missing.push(name);
    }
    expect(missing).toEqual([]);
  });

  it("every pnpm command the docs tell you to run is a real script", async () => {
    const scripts = await knownScripts();
    const unknown = (await quotedPnpmCommands(await markdownFiles()))
      .filter(({ command }) => !scripts.has(command))
      .map(({ command, file }) => `${file} -> pnpm ${command}`);
    expect([...new Set(unknown)].sort()).toEqual([]);
  });

  it("every backticked repo path in the docs resolves from the repo root", async () => {
    // The documentation set matches the reference audit: top-level pages plus `docs/**`. Nested
    // component READMEs (`apps/desktop/README.md`, the development repository's README page) write paths relative
    // to their own directory because they are read from there, so they are not listed here.
    const files = (await markdownFiles()).filter(
      (file) => !file.includes("/") || file.startsWith("docs/"),
    );
    const broken: string[] = [];
    for (const file of files) {
      const text = (await readMarkdown(file)).replace(FENCE_BLOCK_RE, "");
      for (const match of text.matchAll(INLINE_CODE_RE)) {
        const token = (match[1] ?? "").trim();
        if (!isRepoPathToken(token)) continue;
        try {
          await stat(path.join(root, token));
        } catch {
          broken.push(`${file} -> \`${token}\``);
        }
      }
    }
    expect([...new Set(broken)].sort()).toEqual([]);
  });
});
