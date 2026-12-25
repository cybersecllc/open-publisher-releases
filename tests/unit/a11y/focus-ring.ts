/**
 * Shared source reading for the focus-indicator coverage gate (#40).
 *
 * The rule the gate implements, in one paragraph: every interactive element in
 * `apps/web/src/components/**\/*.tsx` must resolve to a visible focus ring. Resolution is ordered,
 * because the shell authors its ring once, globally:
 *
 *   1. A focus utility on the element wins. `focus-visible:` / `focus:` classes that turn the ring
 *      *off* (`outline-none`, `outline-0`, `ring-0`, or a zero-width arbitrary outline) mean the
 *      element has no ring, and fail — these are the overrides that silently cancel the global rule.
 *      A focus utility that paints a ring (`outline-*`, `ring-<width>`, `ring-offset-*`) is an
 *      explicit opt-in and passes.
 *   2. Otherwise the element is covered by the global `:focus-visible { outline: <n>px solid <c> }`
 *      rule in `apps/web/src/styles.css`, provided that rule exists and its width is at least 2 px.
 *      A bare `:focus-visible` selector applies to every element, so this covers the tag and any
 *      class list the element writes.
 *   3. Otherwise the element fails, reported as `path/to/File.tsx:line <tag>`.
 *
 * Elements that cannot take focus at all (`<input type="hidden">`, `<a>` with no `href`) are not
 * interactive for this purpose and are not collected. Everything else is, including elements made
 * focusable by `tabIndex={0}` and the menu/listbox roles the shell manages itself.
 *
 * `tests/unit/a11y-focus-ring.allowlist.json` is the only escape hatch: an entry names the element
 * it exempts, why, and the issue that owns the fix. An entry that no longer matches an element — or
 * one that names an element which now has a ring — fails, so the allowlist cannot rot.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  COMPONENTS,
  ROOT,
  STYLES,
  attributeValue,
  classStringsOf,
  componentFiles,
  jsxAttribute,
  openingElementOf,
  parseSource,
  roleHex,
  type Theme,
} from "./shell-colours";

/** WCAG 2.1 SC 1.4.11 non-text contrast, the floor the ring is held to. Not tunable. */
export const RING_CONTRAST_MIN = 3;
/** The gradient of the ring: thinner than this is not a reliable indicator at 1x. Not tunable. */
export const MIN_RING_WIDTH = 2;

const INTERACTIVE_TAGS = new Set(["button", "input", "select", "textarea"]);
const INTERACTIVE_ROLES = new Set(["listbox", "menuitem", "separator", "menu"]);

/** A focus-variant utility that removes the outline instead of painting one. */
const REMOVES_RING = /^(?:outline-none|outline-0|ring-0|outline-\[0(?:px)?\])$/;
/** A focus-variant utility that paints a ring; enough to count as an explicit opt-in. */
const PAINTS_RING =
  /^(?:outline(?:-\d+)?|outline-offset(?:-\d+)?|ring(?:-\d+)?|ring-offset(?:-\d+)?)$/;

export interface InteractiveElement {
  /** Repository-relative POSIX path, e.g. `apps/web/src/components/Toolbar.tsx`. */
  file: string;
  line: number;
  tag: string;
  /** Every class string the element's `className` can evaluate to. */
  classes: string[];
  /** Whether the element writes a `className` at all. */
  classed: boolean;
  /** Why the element counts as interactive: its tag, an `href`, `tabIndex={0}` or a role. */
  why: "tag" | "href" | "tabindex" | "role";
  /** `file:line:<tag>` — the identity the allowlist names. */
  key: string;
}

export interface FocusResolution {
  element: InteractiveElement;
  ring: "element" | "global" | "none";
  /** The utility or global declaration that decided the result, for the failure message. */
  evidence: string;
}

function lineOf(node: ts.Node, source: ts.SourceFile): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function relativeFile(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

/** A `name="literal"` or `name={"literal"}` attribute value, or null. */
function attributeLiteral(attribute: ts.JsxAttribute): string | null {
  const literal = attributeValue(attribute);
  if (literal !== null) return literal;
  const initializer = attribute.initializer;
  if (initializer !== undefined && ts.isJsxExpression(initializer)) {
    const expression = initializer.expression;
    if (expression === undefined) return null;
    if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
      return expression.text;
    }
    if (ts.isNumericLiteral(expression)) return expression.text;
  }
  return null;
}

function stringAttribute(opening: ts.JsxOpeningLikeElement, name: string): string | null {
  const attribute = jsxAttribute(opening, name);
  return attribute === null ? null : attributeLiteral(attribute);
}

/** Collects interactive elements from one parsed file. Exported so the gate can probe its own rule. */
export function collectElements(source: ts.SourceFile, file: string): InteractiveElement[] {
  const found: InteractiveElement[] = [];
  const visit = (node: ts.Node): void => {
    const opening = openingElementOf(node);
    if (opening !== null) {
      const tag = opening.tagName.getText(source);
      const roleValue = stringAttribute(opening, "role");
      const tabIndex = jsxAttribute(opening, "tabIndex");
      const isHiddenInput = tag === "input" && stringAttribute(opening, "type") === "hidden";
      const isHref = tag === "a" && jsxAttribute(opening, "href") !== null;
      const isTabFocusable = tabIndex !== null && attributeLiteral(tabIndex) === "0";
      const isRoleInteractive = roleValue !== null && INTERACTIVE_ROLES.has(roleValue);
      const why = INTERACTIVE_TAGS.has(tag)
        ? "tag"
        : isHref
          ? "href"
          : isTabFocusable
            ? "tabindex"
            : isRoleInteractive
              ? "role"
              : null;

      if (!isHiddenInput && why !== null) {
        const className = jsxAttribute(opening, "className");
        const classes =
          className === null
            ? []
            : className.initializer !== undefined && ts.isJsxExpression(className.initializer)
              ? classStringsOf(className.initializer.expression)
              : [attributeValue(className) ?? ""];
        const relative = relativeFile(file);
        const line = lineOf(node, source);
        found.push({
          file: relative,
          line,
          tag,
          classes,
          classed: className !== null,
          why,
          key: `${relative}:${line}:<${tag}>`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Every interactive element under `apps/web/src/components`, in file then source order. */
export function interactiveElements(): InteractiveElement[] {
  return componentFiles(COMPONENTS).flatMap((file) => collectElements(parseSource(file), file));
}

/* -------------------------------------------------------------------------------------------- *
 * styles.css
 * -------------------------------------------------------------------------------------------- */

interface CssDeclaration {
  property: string;
  value: string;
}

interface CssBlock {
  selector: string;
  declarations: CssDeclaration[];
}

function cssBlocks(css: string): CssBlock[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks: CssBlock[] = [];
  for (const match of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1]!.split(/[;}]/).pop()!.trim();
    const declarations = match[2]!
      .split(";")
      .map((declaration) => declaration.trim())
      .filter((declaration) => declaration !== "")
      .map((declaration) => {
        const colon = declaration.indexOf(":");
        return {
          property: declaration.slice(0, colon).trim(),
          value: declaration.slice(colon + 1).trim(),
        };
      });
    blocks.push({ selector, declarations });
  }
  return blocks;
}

/** `:focus-visible` rules, optionally scoped to a theme. */
function focusVisibleBlocks(): CssBlock[] {
  return cssBlocks(readFileSync(STYLES, "utf8")).filter((block) =>
    block.selector.split(",").some((selector) => selector.includes(":focus-visible")),
  );
}

export interface RingRule {
  /** `outline` width in px, from the global `:focus-visible` rule. */
  width: number;
  /** The ring colour authored globally. */
  colour: string;
  /** Whether any bare (unscoped) `:focus-visible` selector exists. */
  global: boolean;
}

export function globalRingRule(): RingRule | null {
  const blocks = focusVisibleBlocks().filter((block) =>
    block.selector.split(",").some((selector) => selector.trim() === ":focus-visible"),
  );
  const outset = blocks
    .flatMap((block) => block.declarations)
    .find((declaration) => declaration.property === "outline");
  if (outset === undefined) return null;
  const match = outset.value.match(/^(\d+)px\s+solid\s+(#[0-9a-f]{6})$/i);
  if (match === null) return null;
  return { width: Number(match[1]), colour: match[2]!.toLowerCase(), global: blocks.length > 0 };
}

/** The ring colour in effect per theme, following the `[data-theme="light"] :focus-visible` override. */
export function ringColour(theme: Theme, base: RingRule): string {
  if (theme !== "light") return base.colour;
  for (const block of focusVisibleBlocks()) {
    if (!block.selector.includes('[data-theme="light"]')) continue;
    const colour = block.declarations.find(
      (declaration) => declaration.property === "outline-color",
    );
    if (colour === undefined) continue;
    const reference = colour.value.match(/^var\((--[\w-]+)\)$/);
    return reference === null ? colour.value.toLowerCase() : roleHex(theme, reference[1]!);
  }
  return base.colour;
}

/** The surfaces the ring is drawn on, per theme: every surface a focusable control can sit on. */
export const RING_SURFACES = [
  "--opub-surface-shell",
  "--opub-surface-panel",
  "--opub-surface-raised",
  "--opub-surface-field",
] as const;

/* -------------------------------------------------------------------------------------------- *
 * Resolution
 * -------------------------------------------------------------------------------------------- */

function focusUtilities(classes: string[]): { token: string; utility: string }[] {
  const out: { token: string; utility: string }[] = [];
  for (const classString of classes) {
    for (const raw of classString.split(/\s+/)) {
      if (raw === "") continue;
      const colon = raw.lastIndexOf(":");
      if (colon === -1) continue;
      // `focus-visible:ring-2`, `focus:outline-none`, and `hover:focus-visible:...` alike: the last
      // variant before the utility must be the focus state for the class to act on focus.
      const variant = raw.slice(0, colon);
      if (!/(?:^|:)(?:focus|focus-visible)$/.test(variant)) continue;
      out.push({ token: raw, utility: raw.slice(colon + 1) });
    }
  }
  return out;
}

/** Resolves one element against the ordered rule above. */
export function resolveFocus(element: InteractiveElement, ring: RingRule | null): FocusResolution {
  const utilities = focusUtilities(element.classes);
  const remover = utilities.find((utility) => REMOVES_RING.test(utility.utility));
  if (remover !== undefined) {
    return {
      element,
      ring: "none",
      evidence: `className "${remover.token}" cancels the ring`,
    };
  }
  const painter = utilities.find((utility) => PAINTS_RING.test(utility.utility));
  if (painter !== undefined) {
    return { element, ring: "element", evidence: `className "${painter.token}"` };
  }
  if (ring !== null && ring.global && ring.width >= MIN_RING_WIDTH) {
    return {
      element,
      ring: "global",
      evidence: `styles.css :focus-visible outline: ${ring.width}px solid ${ring.colour}`,
    };
  }
  return {
    element,
    ring: "none",
    evidence:
      ring === null
        ? "no global :focus-visible rule in styles.css"
        : `global :focus-visible ring is ${ring.width}px wide (floor ${MIN_RING_WIDTH}px)`,
  };
}
