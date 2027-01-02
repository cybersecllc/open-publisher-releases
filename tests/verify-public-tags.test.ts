import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Public release tags must resolve to the tree that carries their own version.
 *
 * On 2026-12-27 the public `v0.5.0` tag resolved to the `v0.4.0` snapshot — and so did every tag
 * before it: a tag cut before the snapshot commit landed and never moved, while the `.msi` and
 * `latest.json` described the new build. the development repository's RELEASE-PROTOCOL page requires the tag, the
 * installer and the manifest to name one build, so the check is a script a release runs
 * (`node scripts/verify-public-tags.mjs`) and this test pins both directions of it.
 *
 * The script is exercised through `--from <json>` (an offline tag/version table) so the test never
 * depends on network or `gh` auth; the live path calls the same `checkPublicTags` function.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = path.join(root, "scripts", "verify-public-tags.mjs");

interface Entry {
  tag: string;
  version: string | null;
}

/** Run the script against an offline tag/version table and return its exit code and output. */
async function runWith(
  entries: Entry[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "verify-public-tags-"));
  const file = path.join(dir, "tags.json");
  await writeFile(file, JSON.stringify(entries), "utf8");
  try {
    const result = spawnSync(process.execPath, [scriptPath, "--from", file], { encoding: "utf8" });
    return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("verify-public-tags", () => {
  it("passes when every tag's tree carries the same version", async () => {
    const result = await runWith([
      { tag: "v0.4.0", version: "0.4.0" },
      { tag: "v0.5.0", version: "0.5.0" },
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("ok: 2 release tag(s) checked");
  });

  it("fails naming both versions when a tag points at another version's tree", async () => {
    const result = await runWith([
      { tag: "v0.4.0", version: "0.4.0" },
      { tag: "v0.5.0", version: "0.4.0" },
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "v0.5.0: tag says 0.5.0 but its tree's package.json says 0.4.0",
    );
  });

  it("fails on a tree that carries a newer version than its tag", async () => {
    const result = await runWith([{ tag: "v0.4.0", version: "0.5.0" }]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "v0.4.0: tag says 0.4.0 but its tree's package.json says 0.5.0",
    );
  });

  it("skips, without failing, a tag whose tree predates package.json or is a pre-release", async () => {
    const result = await runWith([
      { tag: "v0.1.0", version: null },
      { tag: "v0.6.0-rc.1", version: "0.5.0" },
      { tag: "v0.5.0", version: "0.5.0" },
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("skip: v0.1.0: tree has no package.json");
    expect(result.stdout).toContain("skip: v0.6.0-rc.1: not a vMAJOR.MINOR.PATCH release tag");
  });
});
