#!/usr/bin/env node
/**
 * Verify that every release tag in the public releases repository resolves to the tree that
 * carries that version in its own `package.json`.
 *
 * Why this exists: on 2026-12-27 the public `v0.5.0` tag resolved to the `v0.4.0` snapshot
 * (the tag had been cut before the snapshot commit landed, and never moved afterwards). Every
 * earlier tag was off by the same one release — `v0.4.0` carried 0.3.1, `v0.3.1` carried 0.3.0 —
 * so anyone who clicked "Source code" on a release page got the previous version's tree while the
 * `.msi` and `latest.json` described the new one. the development repository's RELEASE-PROTOCOL page requires all three to
 * name one build, and nothing checked it.
 *
 * The check reads each tag's `package.json` from the public repo:
 *   - `vMAJOR.MINOR.PATCH` whose tree reports the same version is fine;
 *   - a tree that reports a different version is a failure naming both;
 *   - a tag whose tree has no `package.json` (`v0.1.0` predates it) is reported as skipped, not failed;
 *   - pre-release tags (`vX.Y.Z-rc.N`) are skipped.
 *
 * Usage:
 *   node scripts/verify-public-tags.mjs                 # live: gh api against the public repo
 *   node scripts/verify-public-tags.mjs --from <file>   # offline: JSON array of {tag, version}
 *
 * Exit code 1 when any tag disagrees with its tree.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** The public repo that carries tagged releases and the source snapshot. */
export const RELEASES_REPO = "cybersecllc/open-publisher-releases";

/** The semver release tag shape this check can compare (`vMAJOR.MINOR.PATCH`). */
const RELEASE_TAG_RE = /^v(\d+\.\d+\.\d+)$/;

/**
 * Compare each tag against the `package.json` version found in the tree it points at.
 *
 * `entries` is `{ tag, version }[]` where `version` is `null` when the tree has no `package.json`.
 * Returns `{ problems, skipped }`; `problems` is empty when every comparable tag agrees.
 */
export function checkPublicTags(entries) {
  const problems = [];
  const skipped = [];
  for (const { tag, version } of entries) {
    const match = RELEASE_TAG_RE.exec(tag);
    if (!match) {
      skipped.push(`${tag}: not a vMAJOR.MINOR.PATCH release tag`);
      continue;
    }
    if (version === null || version === undefined) {
      skipped.push(`${tag}: tree has no package.json`);
      continue;
    }
    const expected = match[1];
    if (version !== expected) {
      problems.push(`${tag}: tag says ${expected} but its tree's package.json says ${version}`);
    }
  }
  return { problems, skipped };
}

/** Run a gh api call and return stdout as text; throws with stderr on failure. */
function ghApi(args) {
  return execFileSync("gh", ["api", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Read the tag list and each tag's package.json version from the public repo via `gh`. */
function readLiveEntries(repo) {
  const refs = JSON.parse(ghApi(["repos/" + repo + "/git/matching-refs/tags", "--paginate"]));
  const tags = refs
    .map((ref) => String(ref.ref ?? "").replace(/^refs\/tags\//, ""))
    .filter((name) => RELEASE_TAG_RE.test(name));
  return tags.map((tag) => {
    let version = null;
    try {
      const raw = ghApi([
        "repos/" + repo + "/contents/package.json?ref=" + tag,
        "--jq",
        ".content",
      ]);
      const text = Buffer.from(raw.replace(/\s+/g, ""), "base64").toString("utf8");
      version = JSON.parse(text).version ?? null;
    } catch {
      // A missing package.json (the first release predates it) or a tree with no manifest: stays null
      // and `checkPublicTags` reports it as skipped.
    }
    return { tag, version };
  });
}

function main(argv) {
  const repoIndex = argv.indexOf("--repo");
  const repo = repoIndex >= 0 ? argv[repoIndex + 1] : RELEASES_REPO;
  const fromIndex = argv.indexOf("--from");
  const entries =
    fromIndex >= 0 ? JSON.parse(readFileSync(argv[fromIndex + 1], "utf8")) : readLiveEntries(repo);

  const { problems, skipped } = checkPublicTags(entries);
  for (const line of skipped) console.log(`skip: ${line}`);
  if (problems.length > 0) {
    for (const line of problems) console.error(`FAIL: ${line}`);
    console.error(
      `\n${problems.length} release tag(s) point at a different version's tree. ` +
        "Move the tag to the snapshot commit for that version (docs/RELEASE-PROTOCOL.md step 8).",
    );
    process.exit(1);
  }
  console.log(`ok: ${entries.length} release tag(s) checked against their own package.json`);
}

if (process.argv[1] && process.argv[1].endsWith("verify-public-tags.mjs")) {
  main(process.argv.slice(2));
}
