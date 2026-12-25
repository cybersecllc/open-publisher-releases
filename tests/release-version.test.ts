/**
 * Guard for the release-version preflight.
 *
 * The v0.3.0 tag built an MSI, passed a clean install/launch/uninstall, and then the release gate
 * refused to publish: `tauri.conf.json` said 0.1.0 while the tag said v0.3.0. Nothing compared the
 * manifests, so the mismatch cost a full Windows build cycle to discover. These tests pin the
 * comparison so a forgotten file fails in the unit lane instead.
 */
import { describe, expect, it } from "vitest";
import { check, versions } from "../scripts/release-preflight.mjs";

describe("release version preflight", () => {
  it("reads every manifest that names the app version", () => {
    const found = versions();
    expect(Object.keys(found)).toEqual(
      expect.arrayContaining([
        "package.json",
        "apps/desktop/package.json",
        "apps/desktop/src-tauri/tauri.conf.json",
        "apps/desktop/src-tauri/Cargo.toml",
        "apps/desktop/src-tauri/Cargo.lock#opub-desktop",
      ]),
    );
    for (const value of Object.values(found)) {
      expect(value).toMatch(/^\d+\.\d+\.\d+/);
    }
  });

  it("reports no problems for the committed tree", () => {
    const { found, problems } = check();
    expect(found["apps/desktop/src-tauri/tauri.conf.json"]).toBe(found["package.json"]);
    expect(problems).toEqual([]);
  });

  it("fails when the tag names a different version than the manifests", () => {
    const { found, problems } = check("v999.0.0");
    const current = found["package.json"];
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("v999.0.0");
    expect(problems[0]).toContain(current);
  });

  it("accepts a tag that matches the manifests", () => {
    const version = versions()["package.json"];
    const { problems } = check(`v${version}`);
    expect(problems).toEqual([]);
  });
});
