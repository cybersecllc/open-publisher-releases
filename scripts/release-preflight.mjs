/**
 * Release preflight: every manifest that names the app version must agree.
 *
 * The v0.3.0 tag built an MSI, passed a clean install/launch/uninstall, and THEN the release gate
 * refused to publish because `tauri.conf.json` still said 0.1.0 while the tag said v0.3.0. Every
 * manifest had been left at 0.1.0 since the first release, and nothing in the repo compared them,
 * so the mismatch surfaced only after a ~25 minute Windows build.
 *
 * This test makes the drift impossible to commit: it runs in the ordinary unit lane, so a version
 * bump that forgets one file fails before any tag exists. Pass a tag to compare against it too:
 *
 *   node scripts/release-preflight.mjs v0.3.0
 */
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

const MANIFESTS = [
  "package.json",
  "apps/desktop/package.json",
  "apps/desktop/src-tauri/tauri.conf.json",
  "apps/desktop/src-tauri/Cargo.toml",
];

function versionFrom(relative) {
  const p = path.join(ROOT, relative);
  const text = readFileSync(p, "utf8");
  if (relative.endsWith(".json")) {
    const parsed = JSON.parse(text);
    if (typeof parsed.version !== "string") {
      throw new Error(`${relative} has no top-level "version" string`);
    }
    return parsed.version;
  }
  const match = text.match(/^version\s*=\s*"([^"]+)"/m);
  if (!match) throw new Error(`${relative} has no top-level version = "..." line`);
  return match[1];
}

/** Cargo.lock records the crate's own version; a stale entry ships a mislabelled binary. */
function lockfileVersion() {
  const text = readFileSync(path.join(ROOT, "apps/desktop/src-tauri/Cargo.lock"), "utf8");
  const block = text.match(/\[\[package\]\]\nname = "opub-desktop"\nversion = "([^"]+)"/);
  if (!block) throw new Error("Cargo.lock has no [[package]] block for opub-desktop");
  return block[1];
}

export function versions() {
  const found = Object.fromEntries(MANIFESTS.map((m) => [m, versionFrom(m)]));
  found["apps/desktop/src-tauri/Cargo.lock#opub-desktop"] = lockfileVersion();
  return found;
}

/** Every manifest agrees, and (when given) the tag names the same version. */
export function check(tag) {
  const found = versions();
  const distinct = [...new Set(Object.values(found))];
  const problems = [];
  if (distinct.length !== 1) {
    problems.push(
      `manifests disagree on the app version: ${Object.entries(found)
        .map(([file, v]) => `${file}=${v}`)
        .join(", ")}`,
    );
  }
  if (tag) {
    const wanted = tag.replace(/^v/, "");
    if (distinct.length === 1 && distinct[0] !== wanted) {
      problems.push(
        `the tag is ${tag} but the manifests say ${distinct[0]} - bump every manifest before tagging, or the release gate refuses to publish an MSI whose metadata lies`,
      );
    }
  }
  return { found, problems };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const tag = process.argv[2];
  const { found, problems } = check(tag);
  for (const [file, v] of Object.entries(found)) console.log(`${v}  ${file}`);
  if (problems.length > 0) {
    for (const p of problems) console.error(`release preflight: ${p}`);
    process.exit(1);
  }
  console.log(
    tag ? `release preflight: manifests agree on ${tag}` : "release preflight: manifests agree",
  );
}

/** Convenience for the guard test: the version every manifest must carry. */
export function packageVersion() {
  const found = versions();
  const distinct = [...new Set(Object.values(found))];
  if (distinct.length !== 1) {
    throw new Error(`manifests disagree: ${JSON.stringify(found)}`);
  }
  return distinct[0];
}

export function gitHeadTag() {
  try {
    return execFileSync("git", ["describe", "--tags", "--exact-match", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}
