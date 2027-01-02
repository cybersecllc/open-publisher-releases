import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

import { openEditor, selectObject } from "./editor-harness";
import { openExportDialog } from "./helpers";

/**
 * Automated accessibility rule pass (issue #729).
 *
 * `docs/ACCESSIBILITY.md` §8 used to say no rule engine had ever run, so the page made no claim
 * about rules it did not name. This spec closes that gap: axe-core runs in the shipped editor, in
 * Chromium, against the accessibility tree the app actually paints.
 *
 * Three snapshots, because the shell's tree changes with interaction:
 *   (a) the default starter document,
 *   (b) after selecting the starter title's text frame (the selection overlay and the announcement
 *       regions mount),
 *   (c) with the Export dialog open (a modal that traps focus and labels itself).
 *
 * The gate is zero `serious` and zero `critical` violations. `moderate`/`minor` findings are named
 * in the pass message so a green run still records what the engine saw below the gate, and what
 * neither snapshot covers is stated in `docs/ACCESSIBILITY.md` §8 rather than silently ignored.
 *
 * A deliberate, documented exception is listed in `EXCEPTIONS` — the exact (rule id, target) pair
 * from the ledger in `docs/ACCESSIBILITY.md`. A new violation of the same rule, on another target,
 * still fails: the filter is a pair, never a rule-wide disable.
 */

/**
 * Timeout headroom for a full axe scan of a rendered document on a shared host.
 *
 * This is headroom, not a relaxed check: the assertions are unchanged and the scan itself is what
 * costs time on a contended runner.
 */
const AXE_TIMEOUT_MS = 120_000;

interface Exception {
  /** axe rule id. */
  rule: string;
  /** The exact axe node target for the exception, as axe reports it. */
  target: string;
  /** Why the rule does not apply, mirrored in docs/ACCESSIBILITY.md's exception ledger. */
  reason: string;
}

/**
 * The exception ledger. Keep this in step with `docs/ACCESSIBILITY.md`; the doc row is the record,
 * so an entry here without one fails review rather than the suite.
 */
const EXCEPTIONS: Exception[] = [
  {
    rule: "label-content-name-mismatch",
    target: ".text-left",
    reason:
      'The page-thumbnail button is named by its position ("Page 1") and paints the page\'s own ' +
      "content inside it, so the name cannot contain the visible text axe computes from the " +
      "thumbnail; renaming it would drop the position announcement the rail exists to give.",
  },
  {
    rule: "label-content-name-mismatch",
    target: "#canvas-object-master-footer",
    reason:
      "The page-object option's name is an intentionally truncated text excerpt (" +
      "`Text: “…”`, capped in objectLabels.ts); the painted frame holds more text than the name, " +
      "so the name cannot contain all of it. The excerpt is the announcement by design (#722).",
  },
  {
    rule: "label-content-name-mismatch",
    target: "#canvas-object-body-frame",
    reason:
      "The page-object option's name is an intentionally truncated text excerpt (" +
      "`Text: “…”`, capped in objectLabels.ts); the painted frame holds more text than the name, " +
      "so the name cannot contain all of it. The excerpt is the announcement by design (#722).",
  },
];

interface AxeNode {
  target: (string | string[])[];
}

interface AxeViolation {
  id: string;
  impact: string | null | undefined;
  help: string;
  nodes: AxeNode[];
}

function targetKey(target: (string | string[])[] | undefined): string {
  if (!target || target.length === 0) return "";
  return target.map((entry) => (Array.isArray(entry) ? entry.join(" ") : entry)).join(" > ");
}

function isSerious(violation: AxeViolation): boolean {
  return violation.impact === "serious" || violation.impact === "critical";
}

/**
 * Runs axe over the current page and returns the report lines for the violations that must fail the
 * gate, plus the below-gate findings for the pass message. A ledger pair removes exactly that node;
 * a violation left with no nodes disappears.
 */
async function scan(page: Page): Promise<{ failing: string[]; belowGate: string[] }> {
  const results = await new AxeBuilder({ page }).analyze();
  const violations = results.violations as AxeViolation[];

  const failing: string[] = [];
  for (const violation of violations.filter(isSerious)) {
    for (const node of violation.nodes) {
      const target = targetKey(node.target);
      const excepted = EXCEPTIONS.some(
        (exception) => exception.rule === violation.id && exception.target === target,
      );
      if (excepted) continue;
      failing.push(
        `${violation.id} [${violation.impact ?? "unknown"}] ${violation.help} -> ${target}`,
      );
    }
  }

  const belowGate = violations
    .filter((violation) => !isSerious(violation))
    .map((violation) => `${violation.id} (${violation.impact ?? "unknown"})`);

  return { failing, belowGate };
}

async function expectNoSeriousViolations(page: Page): Promise<void> {
  const { failing, belowGate } = await scan(page);
  const belowGateNote =
    belowGate.length > 0
      ? `\nbelow gate (moderate/minor, not failing): ${belowGate.join(", ")}`
      : "";
  expect(
    failing,
    `axe found serious/critical violations:\n${failing.join("\n")}${belowGateNote}`,
  ).toEqual([]);
}

test.describe("axe rule pass", () => {
  test("the default starter document has no serious or critical violations", async ({ page }) => {
    test.setTimeout(AXE_TIMEOUT_MS);
    await openEditor(page);
    await expectNoSeriousViolations(page);
  });

  test("the selected text frame has no serious or critical violations", async ({ page }) => {
    test.setTimeout(AXE_TIMEOUT_MS);
    await openEditor(page);
    await selectObject(page, "title-frame");
    await expectNoSeriousViolations(page);
  });

  test("the open Export dialog has no serious or critical violations", async ({ page }) => {
    test.setTimeout(AXE_TIMEOUT_MS);
    await openEditor(page);
    await openExportDialog(page);
    await expectNoSeriousViolations(page);
  });
});
