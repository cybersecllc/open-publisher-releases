/**
 * Focus-indicator coverage gate for the editor shell (#40, the open half of "automated contrast +
 * focus-ring checks").
 *
 * The rule this file implements:
 *
 *   Every interactive element in `apps/web/src/components/**\/*.tsx` — `<button>`, `<input>`,
 *   `<select>`, `<textarea>`, `<a href>`, anything with `tabIndex={0}`, and anything carrying a
 *   `role` of `listbox`, `menuitem`, `separator` or `menu` — must resolve to a *visible* focus ring.
 *   Resolution is ordered:
 *
 *     1. A focus utility on the element wins. `focus-visible:` / `focus:` classes that cancel the
 *        ring (`outline-none`, `outline-0`, `ring-0`, `outline-[0px]`) leave the element with no
 *        ring and fail; classes that paint one (`outline-*`, `ring-<width>`, `outline-offset-*`)
 *        are an explicit opt-in and pass.
 *     2. Otherwise the global `:focus-visible { outline: <width>px solid <colour> }` rule in
 *        `apps/web/src/styles.css` covers the element. A bare `:focus-visible` selector applies to
 *        every element, so it covers every tag and class list the shell happens to write — which
 *        is how the shell actually draws its ring today: no component authors a focus utility.
 *     3. Otherwise the element fails, reported as `path/to/File.tsx:line <tag>` with the reason.
 *
 *   `<input type="hidden">` and `<a>` with no `href` cannot take focus and are not collected.
 *
 * The escape hatch is `tests/unit/a11y-focus-ring.allowlist.json`, and it cannot rot: an entry
 * must name an element that still exists, must not name an element that now resolves to a ring,
 * and must carry a reason and an issue id. The ring's own numbers are held to WCAG 2.1 SC 1.4.11
 * (non-text contrast, 3:1) and to a 2 px minimum width, as asserted constants in the first test.
 *
 * This is a static read of the source; the browser proof is the Playwright keyboard lane. What it
 * can do is fail the run when a component cancels the ring or when the global rule loses its
 * width or contrast, which is the regression this gate exists to catch.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  MIN_RING_WIDTH,
  RING_CONTRAST_MIN,
  RING_SURFACES,
  collectElements,
  globalRingRule,
  interactiveElements,
  resolveFocus,
  ringColour,
} from "./a11y/focus-ring";
import { ROOT, THEMES, contrast, roleHex } from "./a11y/shell-colours";

interface AllowlistEntry {
  id: string;
  element: string;
  reason: string;
  issue: string;
}

interface Allowlist {
  ringContrastMin: number;
  minRingWidth: number;
  entries: AllowlistEntry[];
}

function readAllowlist(): Allowlist {
  return JSON.parse(
    readFileSync(path.join(__dirname, "a11y-focus-ring.allowlist.json"), "utf8"),
  ) as Allowlist;
}

const allowlist = readAllowlist();
const elements = interactiveElements();
const ring = globalRingRule();
const resolutions = elements.map((element) => resolveFocus(element, ring));
const allowlisted = new Set(allowlist.entries.map((entry) => entry.element));

describe("focus-ring coverage gate", () => {
  it("pins the ring floors to their WCAG values and to the allowlist header", () => {
    // WCAG 2.1 SC 1.4.11 (non-text contrast) and the minimum indicator width are constants, not
    // configuration: changing either is a loosened gate, and this test is the tripwire.
    expect(RING_CONTRAST_MIN).toBe(3);
    expect(MIN_RING_WIDTH).toBe(2);
    expect(allowlist.ringContrastMin).toBe(RING_CONTRAST_MIN);
    expect(allowlist.minRingWidth).toBe(MIN_RING_WIDTH);
  });

  it("authors a global :focus-visible rule at least 2 px wide", () => {
    expect(ring, "styles.css has no bare :focus-visible outline rule").not.toBeNull();
    expect(ring!.global).toBe(true);
    expect(ring!.width).toBeGreaterThanOrEqual(MIN_RING_WIDTH);
    expect(ring!.colour).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("holds the ring colour to 3:1 against every surface, in both themes", () => {
    const failures: string[] = [];
    for (const theme of THEMES) {
      const colour = ringColour(theme, ring!);
      for (const surface of RING_SURFACES) {
        const ratio = contrast(colour, roleHex(theme, surface));
        if (ratio < RING_CONTRAST_MIN) {
          failures.push(
            `${theme} ring ${colour} on ${surface} ${roleHex(theme, surface)} = ${ratio.toFixed(2)}:1 (floor ${RING_CONTRAST_MIN})`,
          );
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("reads a real element set, not an empty scan", () => {
    // Guards the extractor: if the JSX walk stops finding interactive elements, fail loudly rather
    // than pass an empty set.
    expect(elements.length).toBeGreaterThanOrEqual(100);
    expect(new Set(elements.map((element) => element.file)).size).toBeGreaterThanOrEqual(20);
    expect(elements.filter((element) => element.tag === "button").length).toBeGreaterThanOrEqual(
      50,
    );
    expect(elements.filter((element) => element.tag === "input").length).toBeGreaterThanOrEqual(20);
    expect(new Set(elements.map((element) => element.why))).toContain("role");
  });

  it("collects every interactive spelling and resolves each focus utility", () => {
    // The live tree happens not to use every spelling (`<a href>` is absent, and no component
    // authors a focus utility), so the collector and the resolver are probed on a synthetic source
    // here. Without this, half the rule would be untested code that only ever passes.
    const source = ts.createSourceFile(
      "Probe.tsx",
      [
        "const view = () => (",
        "  <div>",
        '    <button className="px-2 focus-visible:ring-2">a</button>',
        '    <button className="px-2 focus-visible:outline-none">b</button>',
        '    <button className="px-2">c</button>',
        '    <a href="/x">d</a>',
        "    <a>e</a>",
        '    <input type="hidden" value="f" />',
        '    <input type="text" />',
        '    <div role="menu" />',
        '    <div role="menuitem" tabIndex={0} />',
        "    <div tabIndex={0} />",
        '    <span role="menu">g</span>',
        "  </div>",
        ");",
      ].join("\n"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const probe = collectElements(source, path.join(ROOT, "apps/web/src/components/Probe.tsx"));
    // Three buttons, the href anchor, the text input, three role elements and the tabIndex div;
    // the href-less anchor and the hidden input cannot take focus and are not collected.
    expect(probe.map((element) => element.tag)).toEqual([
      "button",
      "button",
      "button",
      "a",
      "input",
      "div",
      "div",
      "div",
      "span",
    ]);
    expect(probe.map((element) => element.why)).toEqual([
      "tag",
      "tag",
      "tag",
      "href",
      "tag",
      "role",
      "tabindex",
      "tabindex",
      "role",
    ]);
    const rings = probe.map((element) => resolveFocus(element, ring));
    expect(rings.map((resolution) => resolution.ring)).toEqual([
      "element",
      "none",
      "global",
      "global",
      "global",
      "global",
      "global",
      "global",
      "global",
    ]);
    expect(rings[0]!.evidence).toContain("focus-visible:ring-2");
    expect(rings[1]!.evidence).toContain("focus-visible:outline-none");
  });

  it("gives every interactive element a visible focus ring, or an allowlist entry", () => {
    const uncovered = resolutions
      .filter((resolution) => resolution.ring === "none")
      .filter((resolution) => !allowlisted.has(resolution.element.key))
      .map(
        (resolution) =>
          `${resolution.element.file}:${resolution.element.line} <${resolution.element.tag}> — ${resolution.evidence}`,
      );
    expect(uncovered).toEqual([]);
  });

  it("keeps every allowlist entry attached to a real, still-uncovered element", () => {
    const stale: string[] = [];
    for (const entry of allowlist.entries) {
      const resolution = resolutions.find((candidate) => candidate.element.key === entry.element);
      if (resolution === undefined) {
        stale.push(`${entry.id}: ${entry.element} — no such interactive element any more`);
        continue;
      }
      if (resolution.ring !== "none") {
        stale.push(
          `${entry.id}: ${entry.element} now has a ${resolution.ring} ring (${resolution.evidence}) — drop the entry`,
        );
      }
    }
    expect(stale).toEqual([]);
  });

  it("requires every allowlist entry to name a reason, an issue and a unique id", () => {
    const incomplete: string[] = [];
    for (const entry of allowlist.entries) {
      if (!/^[A-Z]\d+$/.test(entry.id)) incomplete.push(`${entry.id}: id is not F<number>`);
      if (!/^apps\/web\/src\/components\/.+\.tsx:\d+:<[a-z]+>$/.test(entry.element)) {
        incomplete.push(`${entry.id}: element is not file:line:<tag>`);
      }
      if (entry.reason.trim() === "") incomplete.push(`${entry.id}: no reason`);
      if (!/^#\d+/.test(entry.issue)) incomplete.push(`${entry.id}: no issue id`);
    }
    const ids = allowlist.entries.map((entry) => entry.id);
    expect(new Set(ids).size, "duplicate allowlist ids").toBe(ids.length);
    expect(incomplete).toEqual([]);
  });

  it("is deterministic: a second scan resolves the same elements the same way", () => {
    const again = interactiveElements().map((element) => resolveFocus(element, ring));
    expect(
      JSON.stringify(again.map((resolution) => [resolution.element.key, resolution.ring])),
    ).toBe(
      JSON.stringify(resolutions.map((resolution) => [resolution.element.key, resolution.ring])),
    );
  });
});
