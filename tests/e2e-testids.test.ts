import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * E2E test-id contract: every `data-testid` an e2e spec looks for exists in the app source.
 *
 * Written after a spec shipped `getByTestId("import-report-title")` for a modal whose title id is
 * derived — `Modal` renders `${testId}-title`, i.e. `import-report-dialog-title` (#573). The unit
 * suite was green, the component was correct, and the spec failed only where a browser actually
 * ran, on the Windows lane, two CI cycles after the branch looked finished. A spec that names an id
 * nothing renders reads exactly like an app bug in the log ("element(s) not found"), so the failure
 * is expensive to diagnose the first time and trivial to prevent.
 *
 * Two exemptions, both real rather than convenient:
 *
 *   - **Absence assertions.** `toHaveCount(0)` deliberately names an element that must NOT exist.
 *     Those ids are skipped; they are the half of a spec that proves a dialog closed.
 *   - **Constructed ids.** Many testids are template literals in the source
 *     (`` `rail-tab-${tab}` ``, `` `${testId}-title` ``), so a literal match cannot exist. An id is
 *     accepted when it starts with a template's static `prefix` or ends with its static `suffix` —
 *     the two halves a constructed id can be checked from outside the component.
 *
 * Scope is the Playwright specs only. `getByTestId` is deliberately not used elsewhere.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const APP_DIRS = ["apps/web/src", "packages"] as const;
const SOURCE_EXTENSIONS = [".ts", ".tsx"];

/** How a spec is only allowed to reference an id it does not expect to find. */
const ABSENCE = /toHaveCount\(0\)/;

async function walk(dir: string): Promise<string[]> {
  const entries = await readdir(path.join(root, dir), { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath ?? dir, entry.name)));
}

async function sourceText(): Promise<string> {
  const files = (await Promise.all(APP_DIRS.map(async (dir) => walk(dir))))
    .flat()
    .filter((file) => SOURCE_EXTENSIONS.some((ext) => file.endsWith(ext)))
    .filter((file) => !/\.test\.tsx?$/.test(file));
  const texts = await Promise.all(files.map((file) => readFile(path.join(root, file), "utf8")));
  return texts.join("\n");
}

/**
 * The static halves of every template literal in the source, kept paired.
 *
 * A prefix and a suffix only mean something *together*: `` `${testId}-title` `` has no prefix, so
 * "ends with `-title`" would accept any id at all — exactly the wrong answer for the failure this
 * guard exists to catch. Where a template has no static prefix, the id must instead be built from a
 * base string the source really contains (`"error-dialog"` + `-title`).
 */
interface TemplateId {
  readonly prefix: string;
  readonly suffix: string;
}

function templateHalves(source: string): TemplateId[] {
  const templates = source.match(/`[^`\n]{1,160}`/g) ?? [];
  const halves: TemplateId[] = [];
  for (const template of templates) {
    if (!template.includes("${")) continue;
    const body = template.slice(1, -1);
    const open = body.indexOf("${");
    const close = body.lastIndexOf("}");
    // A fragment with an unterminated `${` is not a template literal (the regex sees inside
    // strings); skip it rather than deriving a prefix from half an expression.
    if (open < 0 || close < open) continue;
    const prefix = body.slice(0, open);
    const suffix = body.slice(close + 1);
    if (prefix !== "" || suffix !== "") halves.push({ prefix, suffix });
  }
  return halves;
}

/** Whether `id` can be the output of `template`, given the literals the source contains. */
function matchesTemplate(id: string, template: TemplateId, source: string): boolean {
  const { prefix, suffix } = template;
  if (id.length < prefix.length + suffix.length) return false;
  if (!id.startsWith(prefix) || !id.endsWith(suffix)) return false;
  if (prefix !== "") return true;
  // No static prefix: the template is `<testId><suffix>`, so the base has to be a real `testId`
  // prop value. A plain string of the same text is not enough — the dialog *kind* `"import-report"`
  // exists everywhere and would vouch for a `-title` id that no component renders.
  const base = id.slice(0, id.length - suffix.length);
  return (
    base !== "" &&
    (source.includes(`testId="${base}"`) || source.includes(`testIdPrefix="${base}"`))
  );
}

interface Usage {
  readonly id: string;
  readonly file: string;
}

async function e2eTestIds(): Promise<Usage[]> {
  const files = (await walk("tests/e2e")).filter((file) => file.endsWith(".spec.ts"));
  const usages: Usage[] = [];
  for (const file of files) {
    const text = await readFile(path.join(root, file), "utf8");
    for (const line of text.split("\n")) {
      if (ABSENCE.test(line)) continue;
      for (const match of line.matchAll(/getByTestId\(\s*"([^"]+)"\s*\)/g)) {
        usages.push({ id: match[1] as string, file });
      }
    }
  }
  return usages;
}

describe("every e2e test id exists in the app source (#573)", () => {
  it("resolves each getByTestId against a literal or a constructed id in apps/web or packages", async () => {
    const [source, usages] = await Promise.all([sourceText(), e2eTestIds()]);
    const templates = templateHalves(source);

    const unresolved = usages.filter(({ id }) => {
      if (source.includes(`"${id}"`)) return false;
      return !templates.some((template) => matchesTemplate(id, template, source));
    });

    expect(
      unresolved.map(({ id, file }) => `${file}: getByTestId("${id}") matches no data-testid`),
      "an e2e spec is looking for an element nobody renders",
    ).toEqual([]);
  });
});
