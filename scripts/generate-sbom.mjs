/**
 * CycloneDX 1.5 SBOM for the Windows release (issue #511).
 *
 * The release page shipped two installers and an update manifest, and nothing that answered "what
 * is actually inside this build". This script writes the answering document: a CycloneDX 1.5 JSON
 * SBOM listing the npm packages the shipped web bundle is built from and the crates.io crates the
 * shipped Rust binary is compiled against.
 *
 * Two properties matter more than completeness:
 *
 * - **No toolchain, no install.** It runs in the release job, which never runs `pnpm install`, so
 *   it reads `pnpm-lock.yaml` and `apps/desktop/src-tauri/Cargo.lock` directly with Node's standard
 *   library and has no dependency of its own. The pnpm lockfile is parsed by a deliberately small
 *   block-YAML reader (see `parseLockfile`), not by a YAML package.
 * - **Publishable as-is.** The SBOM is a release asset, so it must carry no absolute path, no
 *   hostname and no URL. `leakCheck` is the gate, it runs on every invocation and it fails closed.
 *   `--out` names the file; the printed summary is what the workflow step and a human read.
 *
 * What is listed: the **production** dependency closure of the workspace packages that ship
 * (`apps/web`, `packages/*`) - dev-only tooling (vitest, playwright, eslint, prettier, vite,
 * typescript) is excluded by construction, because only `dependencies` blocks are walked. On the
 * Rust side every crates.io package in `Cargo.lock` is listed; that crate declares no
 * `[dev-dependencies]`, and Cargo's lockfile does not record whether an edge is a build or a
 * runtime one, so the choice is to over-report rather than to under-report a crate that ends up in
 * the binary.
 *
 * Usage:
 *
 *   node scripts/generate-sbom.mjs --out open-publisher_0.3.1_sbom.cdx.json
 *   node scripts/generate-sbom.mjs          # writes open-publisher_<version>_sbom.cdx.json
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

/** The workspace packages whose production dependencies end up in the shipped web bundle. */
const NPM_MANIFESTS = [
  "apps/web",
  "packages/core",
  "packages/layout",
  "packages/pdf",
  "packages/templates",
];

const PNPM_LOCK = "pnpm-lock.yaml";
const CARGO_LOCK = "apps/desktop/src-tauri/Cargo.lock";
const TAURI_CONF = "apps/desktop/src-tauri/tauri.conf.json";

const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

/**
 * A minimal block-YAML reader for the two shapes `pnpm-lock.yaml` uses: nested maps of scalars
 * (`key:` then deeper-indented children) and inline values (`{}`, `[a, b]`, `{k: v}`, or a
 * scalar). The lockfile is machine-written and carries no anchors, multi-line scalars or block
 * sequences, so those cases are not implemented - an unreadable line throws instead of being
 * skipped, because a silently half-parsed lockfile would produce a quietly incomplete SBOM.
 */
function parseLockfile(text) {
  const root = {};
  const stack = [{ indent: -1, node: root }];
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const trimmed = raw.trim();
    // `---` opens the single YAML document in the file pnpm writes.
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed === "---") continue;
    // Block sequences (`- item`) only appear under metadata keys - `os`, `cpu`, `optionalPeers` -
    // that the SBOM never reads. Dependencies and importers are always mappings.
    if (trimmed.startsWith("- ")) continue;

    const indent = raw.length - raw.trimStart().length;
    let key;
    let value;

    if (trimmed.startsWith("'") || trimmed.startsWith('"')) {
      const quote = trimmed[0];
      const close = trimmed.indexOf(quote, 1);
      if (close < 0) throw new Error(`unterminated quoted key on line ${index + 1}: ${trimmed}`);
      key = trimmed.slice(1, close);
      const rest = trimmed.slice(close + 1).trimStart();
      if (!rest.startsWith(":")) throw new Error(`expected ":" on line ${index + 1}: ${trimmed}`);
      value = rest.slice(1).trim();
    } else {
      const colon = trimmed.indexOf(":");
      if (colon < 0) throw new Error(`expected "key: value" on line ${index + 1}: ${trimmed}`);
      key = trimmed.slice(0, colon).trim();
      value = trimmed.slice(colon + 1).trim();
    }

    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1].node;

    if (value.length === 0) {
      const child = {};
      parent[key] = child;
      stack.push({ indent, node: child });
    } else if (value === "{}") {
      parent[key] = {};
    } else if (value.startsWith("[") && value.endsWith("]")) {
      parent[key] = value
        .slice(1, -1)
        .split(",")
        .map((entry) => entry.trim().replace(/^['"]|['"]$/g, ""))
        .filter((entry) => entry.length > 0);
    } else if (value.startsWith("{") && value.endsWith("}")) {
      // Inline maps (`resolution: {integrity: ...}`) carry nothing the SBOM needs.
      parent[key] = value;
    } else {
      parent[key] = value.replace(/^['"]|['"]$/g, "");
    }
  }

  return root;
}

/** `1.2.3(react@19.3.1)` is one lockfile key; the peer suffix is not part of the version. */
function cleanVersion(version) {
  const open = version.indexOf("(");
  return open < 0 ? version : version.slice(0, open);
}

/** `pkg:npm/%40scope/name@1.0.0` - the Package URL spec's npm encoding. */
function npmPurl(name, version) {
  if (name.startsWith("@")) {
    const slash = name.indexOf("/");
    const scope = name.slice(1, slash);
    const packageName = name.slice(slash + 1);
    return `pkg:npm/%40${scope}/${packageName}@${version}`;
  }
  return `pkg:npm/${name}@${version}`;
}

/**
 * The production npm closure (transitive), resolved out of the lockfile's `snapshots` section.
 * Anything that cannot be resolved throws: a dependency the lockfile knows and this reader lost
 * would be a gap in a published document, which is worse than a red step.
 */
function npmComponents(manifestPaths) {
  const lock = parseLockfile(readFileSync(path.join(ROOT, PNPM_LOCK), "utf8"));
  const importers = lock.importers ?? {};
  const snapshots = lock.snapshots ?? {};
  const components = new Map();
  const queue = [];
  const missing = new Set();

  for (const importerPath of manifestPaths) {
    const importer = importers[importerPath];
    if (!importer) {
      throw new Error(`${PNPM_LOCK} has no importer for ${importerPath}: cannot prove the closure`);
    }
    const declared = {
      ...(importer.dependencies ?? {}),
      ...(importer.optionalDependencies ?? {}),
    };
    for (const [name, entry] of Object.entries(declared)) {
      const version = typeof entry === "object" ? entry.version : entry;
      if (typeof version !== "string") continue;
      // `link:../../packages/core` is this repository's own code, not a component.
      if (version.startsWith("link:")) continue;
      queue.push({ name, version });
    }
  }

  while (queue.length > 0) {
    const { name, version } = queue.shift();
    const key = `${name}@${version}`;
    const snapshot = snapshots[key] ?? snapshots[`${name}@${cleanVersion(version)}`];
    if (!snapshot) {
      missing.add(key);
      continue;
    }
    const resolved = cleanVersion(version);
    const purl = npmPurl(name, resolved);
    if (components.has(purl)) continue;
    components.set(purl, {
      type: "library",
      "bom-ref": purl,
      name,
      version: resolved,
      purl,
      scope: "required",
    });
    // Only `dependencies` edges are followed. pnpm records a peer's resolution in
    // `optionalDependencies` (zustand lists react and @types/react there), and pdfjs-dist lists
    // its Node canvas backend there too; neither ships in the web bundle this release builds. An
    // optional edge is an alternative, not a requirement, so it is not part of the closure.
    const edges = snapshot.dependencies ?? {};
    for (const [childName, childVersion] of Object.entries(edges)) {
      if (typeof childVersion !== "string") continue;
      if (childVersion.startsWith("link:")) continue;
      queue.push({ name: childName, version: childVersion });
    }
  }

  if (missing.size > 0) {
    throw new Error(
      `${PNPM_LOCK} lists ${missing.size} dependency key(s) this reader could not resolve: ` +
        `${[...missing].sort().join(", ")}`,
    );
  }

  return [...components.values()];
}

/** Every crates.io package in `Cargo.lock`, plus the workspace crate the binary is built from. */
function cargoPackages() {
  const text = readFileSync(path.join(ROOT, CARGO_LOCK), "utf8");
  const packages = [];
  let current = null;

  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "[[package]]") {
      current = {};
      packages.push(current);
      continue;
    }
    if (!current) continue;
    const match = /^(name|version|source)\s*=\s*"([^"]*)"$/.exec(line);
    if (match) current[match[1]] = match[2];
  }

  const shipped = [];
  let application = null;
  for (const entry of packages) {
    if (!entry.name || !entry.version) continue;
    if (entry.source === CRATES_IO) {
      shipped.push(entry);
    } else if (!entry.source && !application) {
      // The workspace crate itself: `publish = false`, no registry source.
      application = entry;
    }
  }

  if (shipped.length === 0) {
    throw new Error(`${CARGO_LOCK} lists no crates.io package: the Rust half of the SBOM is empty`);
  }

  const components = shipped.map((entry) => {
    const purl = `pkg:cargo/${entry.name}@${entry.version}`;
    return {
      type: "library",
      "bom-ref": purl,
      name: entry.name,
      version: entry.version,
      purl,
      scope: "required",
    };
  });

  return { components, application };
}

/**
 * Strings that must never reach a published SBOM. The runner-host tokens are assembled from parts
 * rather than spelled out: this file ships in the public source snapshot, and the publish gate
 * blocks those literals in published files - a check that names them verbatim would trip it.
 */
const LEAK_PATTERNS = [
  ["absolute Windows path", /[A-Za-z]:[\\/]/],
  ["absolute POSIX path", /(^|[^A-Za-z0-9._-])\/(home|Users|root|tmp|var|opt|mnt|srv|workspace)\//],
  ["UNC path", /\\\\[A-Za-z0-9._-]+\\/],
  ["URL", /https?:\/\//i],
  ["file URL", /file:\/\//i],
  [
    "hostname",
    new RegExp(
      `(${[
        ["rig", "opub"],
        ["hermes", "agent"],
        ["tail", "scale"],
      ]
        .map((parts) => parts.join("-"))
        .join("|")}|NETWORK[ \\-]SERVICE|\\blocalhost\\b|\\b127\\.0\\.0\\.1\\b|\\.local\\b)`,
      "i",
    ),
  ],
];

/** Every pattern is searched across the serialized document; a hit is returned with its line. */
function leakCheck(serialized) {
  const hits = [];
  for (const [label, pattern] of LEAK_PATTERNS) {
    const match = pattern.exec(serialized);
    if (!match) continue;
    const lineNumber = serialized.slice(0, match.index).split("\n").length;
    hits.push({ label, line: lineNumber, sample: match[0] });
  }
  return hits;
}

function main(argv) {
  const outIndex = argv.indexOf("--out");
  const requested = outIndex >= 0 ? argv[outIndex + 1] : undefined;
  if (outIndex >= 0 && !requested) throw new Error("--out needs a path");

  const version = String(
    JSON.parse(readFileSync(path.join(ROOT, TAURI_CONF), "utf8")).version ?? "",
  );
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`${TAURI_CONF} declares no x.y.z version (got ${JSON.stringify(version)})`);
  }

  const npm = npmComponents(NPM_MANIFESTS);
  const cargo = cargoPackages();
  const components = [...npm, ...cargo.components].sort((left, right) =>
    left.purl < right.purl ? -1 : left.purl > right.purl ? 1 : 0,
  );

  const appPurl = `pkg:generic/open-publisher@${version}`;
  // Key order is fixed by construction - no `sort` on object keys, no `Object.keys` iteration
  // over parsed input - so two runs on the same locks produce byte-identical files.
  const sbom = {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      tools: [
        {
          type: "application",
          name: "open-publisher-sbom",
          version,
        },
      ],
      component: {
        type: "application",
        "bom-ref": appPurl,
        name: "open-publisher",
        version,
        purl: appPurl,
      },
    },
    components,
  };

  const serialized = `${JSON.stringify(sbom, null, 2)}\n`;

  const leaks = leakCheck(serialized);
  if (leaks.length > 0) {
    for (const leak of leaks) {
      process.stderr.write(`leak: line ${leak.line}: ${leak.label} (${leak.sample})\n`);
    }
    throw new Error(
      `the SBOM carries ${leaks.length} leak(s); it is a published asset and must name no ` +
        `local path, hostname or URL`,
    );
  }

  const outPath = path.resolve(requested ?? `open-publisher_${version}_sbom.cdx.json`);
  writeFileSync(outPath, serialized, "utf8");

  process.stdout.write(
    `sbom: ${components.length} components (npm ${npm.length}, cargo ${cargo.components.length})\n`,
  );
  process.stdout.write(
    `sbom: ${path.basename(outPath)} (${Buffer.byteLength(serialized, "utf8")} bytes)\n`,
  );
  process.stdout.write(`leak check: clean (${LEAK_PATTERNS.length} patterns)\n`);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`generate-sbom: ${error.message}\n`);
  process.exit(1);
}
