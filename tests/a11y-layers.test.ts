/**
 * Accessibility contract for the Layers panel (#40, audit items A6 and A7).
 *
 * `docs/ACCESSIBILITY.md` claims selection is in the accessibility tree and that the visibility and
 * lock toggles name the state they are in. Both claims are derived here from the JSX the panel
 * really renders, because the panel is plain JSX with no conditional wrapper around these
 * attributes; `tests/e2e/editor-shell.spec.ts` proves the same names and pressed states in a real
 * browser.
 *
 * A4-style arithmetic is not needed: the defect this pins is a contradiction between two strings,
 * not a measurement.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const panelPath = path.join(root, "apps", "web", "src", "components", "LayersPanel.tsx");
const auditPath = path.join(root, "docs", "ACCESSIBILITY.md");

function panel(): string {
  return readFileSync(panelPath, "utf8");
}

/** The JSX of one control, from its `data-testid` back to the opening `<button`, through its close. */
function buttonBlock(testId: string): string {
  const source = panel();
  const marker = source.indexOf(`data-testid="${testId}"`);
  expect(marker, `LayersPanel.tsx renders no ${testId} control`).toBeGreaterThan(-1);
  const start = source.lastIndexOf("<button", marker);
  const end = source.indexOf("</button>", marker);
  return source.slice(start, end);
}

/** The open-items table ids, read from the audit itself. */
function openItemIds(): string[] {
  const audit = readFileSync(auditPath, "utf8");
  const section = audit.slice(audit.indexOf("## Open items"));
  return [...section.matchAll(/^\| (A\d+) \|/gm)].map((match) => match[1]!);
}

describe("accessibility contract: the Layers panel", () => {
  it("names the layers list and exposes selection as a pressed state on each row", () => {
    expect(panel()).toMatch(/<ul[^>]*data-testid="layers-list"[^>]*aria-label="Layers"/);

    const select = buttonBlock("layer-select");
    // Shift-click toggles membership, so "pressed" is exactly "this object is in the selection".
    expect(select).toMatch(/aria-pressed=\{selected\}/);
    expect(select).toMatch(/onClick=/);
  });

  it("names the visibility toggle by state and repeats that state in aria-pressed", () => {
    const toggle = buttonBlock("layer-visibility");
    const label = toggle.match(/aria-label=\{`([^`]*)`\}/)?.[1] ?? "";
    expect(label).toContain('object.visible ? "visible" : "hidden"');
    // The state word must appear in the name, and pressed must mean "visible".
    expect(toggle).toMatch(/aria-pressed=\{object\.visible\}/);
    expect(toggle).not.toMatch(/aria-pressed=\{!object\.visible\}/);
    // A label that names the action cannot also carry the state as a pressed value.
    expect(label).not.toMatch(/"Hide"|"Show"/);
  });

  it("names the lock toggle by state and repeats that state in aria-pressed", () => {
    const toggle = buttonBlock("layer-lock");
    const label = toggle.match(/aria-label=\{`([^`]*)`\}/)?.[1] ?? "";
    expect(label).toContain('object.locked ? "locked" : "unlocked"');
    expect(toggle).toMatch(/aria-pressed=\{object\.locked\}/);
    expect(label).not.toMatch(/"Lock"|"Unlock"/);
  });

  it("records A6 and A7 as fixed and no longer open in the audit", () => {
    const open = openItemIds();
    for (const id of ["A6", "A7"]) expect(open).not.toContain(id);

    const audit = readFileSync(auditPath, "utf8");
    const fixed = audit.slice(audit.indexOf("## Fixes landed"));
    for (const id of ["A6", "A7"]) expect(fixed).toContain(`| ${id} |`);
    // The audit must not keep claiming the toggles are inverted.
    expect(audit).not.toMatch(/aria-pressed` is inverted/);
  });
});
