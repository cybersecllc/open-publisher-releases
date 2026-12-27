import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * License contract.
 *
 * The project is MIT and that has to be true in three places at once: the `LICENSE` file that grants
 * the rights, every `package.json` that tooling reads (`pnpm licenses`, `npm pack`, SBOM generators),
 * and the Rust manifest that ships the desktop binary. A manifest that drifts from the file is how a
 * repository ends up "MIT" on GitHub and `UNLICENSED` in a published tarball, so each of the three is
 * asserted here — and the license text is compared word for word, so a paraphrase of the grant (an
 * added clause, a dropped warranty disclaimer) fails instead of passing as "close enough".
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The one copyright line this project uses, in every artifact that carries one. */
const COPYRIGHT_LINE = "Copyright (c) 2026 Scott (cybersecllc)";

/**
 * The canonical OSI MIT text, exactly as `https://opensource.org/license/mit` renders it.
 *
 * The body is everything except the copyright line, which the test re-inserts, so the comparison
 * covers the permission grant, the notice condition and the disclaimer in full.
 */
const MIT_BODY = `MIT License

{{copyright}}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

/** Every `package.json` the workspace publishes from: the root plus each `apps/*`/`packages/*`. */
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

describe("license contract", () => {
  it("ships the verbatim MIT text under the project's copyright line", async () => {
    const text = await readFile(path.join(root, "LICENSE"), "utf8");
    expect(text.replace(/\r\n/g, "\n")).toBe(MIT_BODY.replace("{{copyright}}", COPYRIGHT_LINE));
  });

  it("declares MIT in every package.json", async () => {
    const manifests = await packageManifests();
    expect(manifests.length).toBeGreaterThan(6);
    const wrong: string[] = [];
    for (const manifest of manifests) {
      const pkg = JSON.parse(await readFile(path.join(root, manifest), "utf8")) as {
        license?: string;
      };
      if (pkg.license !== "MIT") wrong.push(`${manifest} -> ${pkg.license ?? "missing"}`);
    }
    expect(wrong).toEqual([]);
  });

  it("declares MIT in the desktop Rust manifest", async () => {
    const cargo = await readFile(path.join(root, "apps/desktop/src-tauri/Cargo.toml"), "utf8");
    expect(cargo).toMatch(/^license\s*=\s*"MIT"$/m);
  });

  it("links the LICENSE file from the README", async () => {
    const readme = await readFile(path.join(root, "README.md"), "utf8");
    expect(readme).toContain("](LICENSE)");
    expect(readme).toContain(COPYRIGHT_LINE);
  });

  /**
   * Vendored assets are somebody else's work under somebody else's terms, and the offline spell
   * checker's word list is the one the product ships inside the app bundle. MIT covers *our* code;
   * it does not re-license SCOWL, so the upstream grant has to travel beside the list — and a
   * `.txt` dropped into `preflight/` without its notice is how that silently stops being true.
   */
  it("ships the upstream copyright notice beside every vendored word list", async () => {
    const directory = path.join(root, "apps/web/src/preflight");
    const lists = (await readdir(directory)).filter(
      (name) => name.endsWith(".txt") && !name.endsWith(".COPYRIGHT.txt"),
    );
    expect(lists.some((name) => /^english-words\.\d+\.txt$/u.test(name))).toBe(true);

    const problems: string[] = [];
    for (const list of lists) {
      const notice = list.replace(/\.txt$/, ".COPYRIGHT.txt");
      let text: string;
      try {
        text = await readFile(path.join(directory, notice), "utf8");
      } catch {
        problems.push(`${list}: no ${notice} beside it`);
        continue;
      }
      // The grant itself, not a placeholder: the notice is what the licence requires be kept.
      if (!/permission to use|permission is hereby granted/i.test(text)) {
        problems.push(`${list}: ${notice} carries no permission grant`);
      }
      if (!/Kevin Atkinson|SCOWL/i.test(text)) {
        problems.push(`${list}: ${notice} does not name the upstream author`);
      }
    }
    expect(problems).toEqual([]);
  });
});
