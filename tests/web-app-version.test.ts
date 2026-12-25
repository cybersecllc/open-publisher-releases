/**
 * Application-version contract (#185).
 *
 * `manifest.json` in every saved `.opub` records the app that wrote it. That value used to be a
 * hand-copied `"0.0.0"` literal, so a released 0.1.0 build wrote documents that claimed to come
 * from a pre-release. The version is now read from the repository `package.json` (via
 * `apps/web/src/version.ts`), and this test is the thing that keeps the two from drifting: whoever
 * bumps the release edits `package.json` once and every consumer follows.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { OPUB_APP_VERSION } from "../apps/web/src/version.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
  version: string;
};

describe("app version (#185)", () => {
  it("is the package version, not a hand-copied literal", () => {
    expect(OPUB_APP_VERSION).toBe(packageJson.version);
  });

  it("writes a real release version into saved manifests", () => {
    expect(OPUB_APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(OPUB_APP_VERSION, "0.0.0 is a placeholder, not a release").not.toBe("0.0.0");
  });
});
