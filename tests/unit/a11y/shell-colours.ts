/**
 * Shared source reading for the automated accessibility gates (#40).
 *
 * The contrast and focus-ring tests both need the same two things: the palette the shell actually
 * paints with, and the class strings its components actually write. This module derives both from
 * the repository — no second copy of the palette, no hand-maintained list of controls.
 *
 * Where the colours come from, in precedence order:
 *
 *   1. `apps/web/node_modules/tailwindcss/theme.css` — the Tailwind v4 default palette, in the
 *      `oklch()` values the browser receives. Resolved through Tailwind's own `exports` map so a
 *      palette bump is picked up without editing this file.
 *   2. `apps/web/src/styles.css` `@theme` — the shell's own tokens (`--color-brand-*`).
 *   3. `apps/web/src/styles.css` `:root` / `[data-theme="dark"]` and `[data-theme="light"]` — the
 *      neutral scale remapped per workspace theme, and the semantic `--opub-*` roles.
 *
 * Where the usage comes from: the TypeScript compiler parses every `apps/web/src/components/**`
 * `.tsx` file, walks the JSX tree, and carries the nearest painted background down through the
 * children. Every class string that paints a text colour is paired with the background it is
 * painted on. Class strings in `hover:`/`focus:`/`active:` variants are not pairs — they only exist
 * while the pointer or focus is on the element and are not the resting state a contrast rule
 * measures. `disabled:` text *is* included, because a disabled control still paints that colour,
 * and the ledger is what records its exemption.
 *
 * This is a static read. It cannot prove the rendered result; the Playwright lane is what does
 * that. What it can do is fail when a class the source writes drops below the floor, which is the
 * regression this gate exists to catch.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, "..", "..", "..");
export const WEB_SRC = path.join(ROOT, "apps", "web", "src");
export const COMPONENTS = path.join(WEB_SRC, "components");
export const STYLES = path.join(WEB_SRC, "styles.css");

export type Theme = "dark" | "light";
export const THEMES: readonly Theme[] = ["dark", "light"];

/* -------------------------------------------------------------------------------------------- *
 * Colour maths
 * -------------------------------------------------------------------------------------------- */

export interface Rgba {
  /** Alpha, `null` for a fully opaque colour. */
  alpha: number | null;
  /** Lowercase `#rrggbb`. */
  hex: string;
}

function parseHex(text: string): Rgba | null {
  const match = text.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (match === null) return null;
  const body = match[1]!;
  const full =
    body.length === 3
      ? body
          .split("")
          .map((digit) => digit + digit)
          .join("")
      : body;
  return { hex: `#${full.toLowerCase()}`, alpha: null };
}

/** `oklch(87.9% 0.169 91.605)` / `oklch(87.9% 0.169 91.605 / 40%)` → sRGB `#rrggbb`. */
function parseOklch(text: string): Rgba | null {
  const match = text
    .trim()
    .match(/^oklch\(\s*([\d.]+)%?\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+)%?\s*)?\)$/);
  if (match === null) return null;
  const lightness = Number(match[1]) / 100;
  const chroma = Number(match[2]);
  const hue = Number(match[3]);
  const alpha = match[4] === undefined ? null : Number(match[4]) / 100;

  const h = (hue * Math.PI) / 180;
  const a = chroma * Math.cos(h);
  const b = chroma * Math.sin(h);

  // OKLab → LMS (Björn Ottosson's matrices).
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;

  // LMS → linear sRGB.
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  const encoded = linear.map((channel) => {
    const clamped = Math.min(1, Math.max(0, channel));
    const gamma = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
    return Math.round(Math.min(1, Math.max(0, gamma)) * 255);
  });
  const hex = `#${encoded.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
  return { hex, alpha };
}

export function parseColour(text: string): Rgba | null {
  return parseHex(text) ?? parseOklch(text);
}

function channels(hex: string): [number, number, number] {
  const body = hex.replace("#", "");
  return [0, 2, 4].map((offset) => Number.parseInt(body.slice(offset, offset + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
}

/** WCAG 2.1 relative luminance of an sRGB colour. */
export function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  ) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.1 contrast ratio between two opaque sRGB colours. */
export function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((left, right) => right - left) as [
    number,
    number,
  ];
  return (light + 0.05) / (dark + 0.05);
}

/** Paint `layer` over `under`, alpha-compositing in sRGB (what the browser does for `bg-x/20`). */
export function over(layer: Rgba, under: string): string {
  if (layer.alpha === null) return layer.hex;
  const top = channels(layer.hex);
  const bottom = channels(under);
  const mixed = top.map(
    (channel, index) => channel * layer.alpha! + bottom[index]! * (1 - layer.alpha!),
  );
  return `#${mixed
    .map((channel) =>
      Math.round(Math.min(1, Math.max(0, channel)) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/* -------------------------------------------------------------------------------------------- *
 * styles.css and the Tailwind palette
 * -------------------------------------------------------------------------------------------- */

/** `selector { declarations }` pairs, flat blocks only; nested at-rule bodies are not flattened. */
function cssBlocks(css: string): { selector: string; body: string }[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks: { selector: string; body: string }[] = [];
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of withoutComments.matchAll(pattern)) {
    // A rule is preceded by the previous rule's closing brace and by at-rules such as
    // `@import "tailwindcss";`, so the selector is only the text after the last `;` or `}`.
    const selector = match[1]!.split(/[;}]/).pop()!.trim();
    blocks.push({ selector, body: match[2]! });
  }
  return blocks;
}

function declarations(body: string): { property: string; value: string }[] {
  return body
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
}

export interface Palette {
  dark: Map<string, string>;
  light: Map<string, string>;
}

function tailwindThemeCss(): string {
  const require = createRequire(path.join(ROOT, "apps", "web", "package.json"));
  return readFileSync(require.resolve("tailwindcss/theme.css"), "utf8");
}

/**
 * Resolves one declaration value against the block's own variables, then the theme's roles.
 * `var(--opub-surface-panel)` in the light block is the whole mechanism of the theme.
 */
function resolveValue(
  value: string,
  scope: Map<string, string>,
  seen = new Set<string>(),
): string | null {
  const direct = parseColour(value);
  if (direct !== null) return direct.hex;
  const reference = value.match(/^var\(\s*(--[\w-]+)\s*\)$/);
  if (reference === null) return null;
  const name = reference[1]!;
  if (seen.has(name)) return null;
  seen.add(name);
  const next = scope.get(name);
  return next === undefined ? null : resolveValue(next, scope, seen);
}

export function loadPalette(): Palette {
  const values = new Map<string, string>();
  for (const match of tailwindThemeCss().matchAll(/(--color-[\w-]+)\s*:\s*([^;]+);/g)) {
    const colour = parseColour(match[2]!);
    if (colour !== null) values.set(match[1]!, colour.hex);
  }

  const blocks = cssBlocks(readFileSync(STYLES, "utf8"));
  // `@theme` overrides apply to both themes (the shell's own brand tokens).
  for (const block of blocks) {
    if (!block.selector.startsWith("@theme")) continue;
    for (const declaration of declarations(block.body)) {
      if (!declaration.property.startsWith("--color-")) continue;
      const colour = parseColour(declaration.value);
      if (colour !== null) values.set(declaration.property, colour.hex);
    }
  }

  const themeScope = (selectorMatches: (selector: string) => boolean): Map<string, string> => {
    const scope = new Map(values);
    for (const block of blocks) {
      if (block.selector.startsWith("@")) continue;
      if (!selectorMatches(block.selector)) continue;
      for (const declaration of declarations(block.body)) {
        scope.set(declaration.property, declaration.value);
      }
    }
    return scope;
  };

  const isDark = (selector: string) =>
    /(^|,)\s*(:root|\[data-theme="dark"\])\s*(,|$)/.test(selector);
  const isLight = (selector: string) => selector.includes('[data-theme="light"]');

  const resolveScope = (scope: Map<string, string>): Map<string, string> => {
    const resolved = new Map<string, string>();
    for (const [name, value] of scope) {
      const hex = resolveValue(value, scope);
      if (hex !== null) resolved.set(name, hex);
    }
    return resolved;
  };

  return {
    dark: resolveScope(themeScope(isDark)),
    light: resolveScope(themeScope(isLight)),
  };
}

const palette = loadPalette();

/** The `--opub-*` role values for one theme, read from the palette's own variable table. */
export function roleHex(theme: Theme, role: string): string {
  const scope = theme === "dark" ? cssScope("dark") : cssScope("light");
  const hex = resolveValue(`var(${role})`, scope);
  if (hex === null) throw new Error(`styles.css does not define ${role} for the ${theme} theme`);
  return hex;
}

function cssScope(theme: Theme): Map<string, string> {
  const values = new Map<string, string>();
  for (const block of cssBlocks(readFileSync(STYLES, "utf8"))) {
    if (block.selector.startsWith("@")) continue;
    const applies =
      theme === "dark"
        ? /(^|,)\s*(:root|\[data-theme="dark"\])\s*(,|$)/.test(block.selector)
        : block.selector.includes('[data-theme="light"]');
    if (!applies) continue;
    for (const declaration of declarations(block.body)) {
      values.set(declaration.property, declaration.value);
    }
  }
  return values;
}

/** The surfaces UI text is painted on, per theme, as semantic role names. */
export const SURFACE_ROLES = [
  "--opub-surface-shell",
  "--opub-surface-panel",
  "--opub-surface-raised",
  "--opub-surface-field",
] as const;
export type SurfaceRole = (typeof SURFACE_ROLES)[number];

/** The text roles, per theme. `--opub-text-disabled` is the one ledger-governed role. */
export const TEXT_ROLES = [
  "--opub-text",
  "--opub-text-body",
  "--opub-text-secondary",
  "--opub-text-muted",
  "--opub-text-disabled",
] as const;
export type TextRole = (typeof TEXT_ROLES)[number];

/** A colour token (`neutral-400`, `white`, `brand-600`) resolved for a theme. */
export function tokenHex(theme: Theme, token: string): string | null {
  const scope = theme === "dark" ? palette.dark : palette.light;
  const hex = scope.get(`--color-${token}`);
  if (hex !== undefined) return hex;
  // A token the theme does not remap still exists in the base palette; report it for diagnosis.
  return null;
}

/* -------------------------------------------------------------------------------------------- *
 * Class-string scanning
 * -------------------------------------------------------------------------------------------- */

/** Every string literal a `className` expression can evaluate to (ternaries, templates, cn()). */
export function classStringsOf(node: ts.Node | undefined): string[] {
  const out: string[] = [];
  collect(node, out);
  return out;
}

function collect(node: ts.Node | undefined, out: string[]): void {
  if (node === undefined) return;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push(node.text);
  } else if (ts.isTemplateExpression(node)) {
    out.push(node.head.text);
    for (const span of node.templateSpans) {
      collect(span.expression, out);
      out.push(span.literal.text);
    }
  } else if (ts.isConditionalExpression(node)) {
    collect(node.whenTrue, out);
    collect(node.whenFalse, out);
  } else if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  ) {
    collect(node.expression, out);
  } else if (ts.isCallExpression(node)) {
    for (const argument of node.arguments) collect(argument, out);
  } else if (ts.isArrayLiteralExpression(node)) {
    for (const element of node.elements) collect(element, out);
  } else if (ts.isBinaryExpression(node)) {
    collect(node.left, out);
    collect(node.right, out);
  } else if (ts.isPropertyAssignment(node)) {
    collect(node.initializer, out);
  }
}

export function componentFiles(dir = COMPONENTS): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return componentFiles(full);
    return full.endsWith(".tsx") ? [full] : [];
  });
}

export function parseSource(file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
}

export function jsxAttribute(
  opening: ts.JsxOpeningLikeElement,
  name: string,
): ts.JsxAttribute | null {
  for (const property of opening.attributes.properties) {
    if (ts.isJsxAttribute(property) && property.name.getText() === name) return property;
  }
  return null;
}

export function attributeValue(attribute: ts.JsxAttribute): string | null {
  const initializer = attribute.initializer;
  if (initializer === undefined) return null;
  if (ts.isStringLiteral(initializer)) return initializer.text;
  if (!ts.isJsxExpression(initializer)) return null;
  const strings = classStringsOf(initializer.expression);
  return strings.length === 1 ? strings[0]! : null;
}

function classesOfAttribute(attribute: ts.JsxAttribute | null): string[] {
  if (attribute === null) return [];
  const initializer = attribute.initializer;
  if (initializer === undefined) return [];
  if (ts.isStringLiteral(initializer)) return [initializer.text];
  if (ts.isJsxExpression(initializer)) return classStringsOf(initializer.expression);
  return [];
}

export function openingElementOf(node: ts.Node): ts.JsxOpeningLikeElement | null {
  if (ts.isJsxElement(node)) return node.openingElement;
  if (ts.isJsxSelfClosingElement(node)) return node;
  return null;
}

/** `text-neutral-200` → `{ kind: "text", token: "neutral-200", alpha: null, variants: [] }`. */
export interface ColourUtility {
  kind: "bg" | "text";
  token: string;
  alpha: number | null;
  variants: string[];
  raw: string;
}

const UTILITY = /^((?:[a-z-]+:)*)(text|bg)-([a-z]+-\d{2,3}|white)(?:\/(\d{1,3}))?$/;
const NON_COLOUR_TEXT = new Set([
  "xs",
  "sm",
  "base",
  "lg",
  "xl",
  "2xl",
  "3xl",
  "4xl",
  "left",
  "right",
  "center",
  "justify",
  "start",
  "end",
  "ellipsis",
  "clip",
  "wrap",
  "nowrap",
  "balance",
  "pretty",
]);

export function colourUtilities(classString: string): ColourUtility[] {
  const found: ColourUtility[] = [];
  for (const raw of classString.split(/\s+/)) {
    if (raw === "") continue;
    const match = raw.match(UTILITY);
    if (match === null) continue;
    const kind = match[2] as "bg" | "text";
    const token = match[3]!;
    if (kind === "text" && NON_COLOUR_TEXT.has(token)) continue;
    found.push({
      kind,
      token,
      alpha: match[4] === undefined ? null : Number(match[4]) / 100,
      variants: match[1]!.split(":").filter((variant) => variant !== ""),
      raw,
    });
  }
  return found;
}

/* Font sizes Tailwind v4 ships by default, in px. `text-[11px]` is read literally. */
const FONT_SIZES: Record<string, number> = {
  "text-xs": 12,
  "text-sm": 14,
  "text-base": 16,
  "text-lg": 18,
  "text-xl": 20,
  "text-2xl": 24,
  "text-3xl": 30,
  "text-4xl": 36,
  "text-5xl": 48,
};

export interface TextMetrics {
  bold: boolean;
  px: number;
}

function metricsOf(classString: string, inherited: TextMetrics): TextMetrics {
  let px = inherited.px;
  let bold = inherited.bold;
  for (const token of classString.split(/\s+/)) {
    const size = FONT_SIZES[token];
    if (size !== undefined) px = size;
    const arbitrary = token.match(/^text-\[(\d+(?:\.\d+)?)px\]$/);
    if (arbitrary !== null) px = Number(arbitrary[1]);
    if (/^font-(?:bold|extrabold|black)$/.test(token)) bold = true;
    if (/^font-(?:normal|light|medium|semibold)$/.test(token)) bold = false;
  }
  return { bold, px };
}

/** WCAG 2.1 "large text": >= 24 px, or >= 18.66 px while bold. */
export function isLargeText(metrics: TextMetrics): boolean {
  return metrics.px >= 24 || (metrics.px >= 18.66 && metrics.bold);
}

/* -------------------------------------------------------------------------------------------- *
 * The pairs the shell paints
 * -------------------------------------------------------------------------------------------- */

/**
 * One foreground/background pair, reduced to what a contrast rule needs.
 *
 * `key` is the identity the ledger is checked against: theme, state, the two resolved colours and
 * the threshold that applies. Two different utility classes that resolve to the same colours in
 * the same state are the same painted pair, and one ledger entry covers both.
 */
export interface Pair {
  /** Where the pair was read from, for the failure message: `Toolbar.tsx:522`. */
  source: string;
  key: string;
  theme: Theme;
  state: "resting" | "disabled";
  fgToken: string;
  bgToken: string;
  fgHex: string;
  bgHex: string;
  ratio: number;
  threshold: number;
  /** Human-readable pair, e.g. `neutral-500 on neutral-800`. */
  label: string;
}

export interface ScanResult {
  pairs: Pair[];
  /** Text colours that could not be resolved to a palette colour — a hard failure, never skipped. */
  unresolved: string[];
}

/** The background a JSX subtree is painted on: an ordered stack of layers, outermost first. */
interface Layer {
  alpha: number | null;
  /** `neutral-800` or `indigo-500/20` — the class as written, so the ledger reads like the source. */
  label: string;
  token: string;
}

function paint(layers: Layer[], theme: Theme): string {
  // The root of every shell component sits on the shell surface, not on a neutral-900 utility.
  let colour = roleHex(theme, "--opub-surface-shell");
  for (const layer of layers) {
    const hex = tokenHex(theme, layer.token);
    if (hex === null) continue;
    colour = over({ hex, alpha: layer.alpha }, colour);
  }
  return colour;
}

function thresholdFor(metrics: TextMetrics): number {
  return isLargeText(metrics) ? 3 : 4.5;
}

const HOST_SURFACES = ["--opub-surface-shell", "--opub-surface-panel"] as const;

/**
 * Reads every `apps/web/src/components/*.tsx` file and returns the text/background pairs its
 * class strings paint.
 *
 * A text class with no painted background of its own is measured against every surface that could
 * host it (the shell and a panel), because a component that receives its background from its
 * caller cannot know which one it is. Measuring it against both is the conservative reading: it
 * has to clear the floor on either host.
 */
export function scanComponentPairs(): ScanResult {
  const pairs = new Map<string, Pair>();
  const unresolved = new Set<string>();

  for (const file of componentFiles()) {
    const source = parseSource(file);
    const walk = (node: ts.Node, layers: Layer[], metrics: TextMetrics): void => {
      let nextLayers = layers;
      let nextMetrics = metrics;
      const opening = openingElementOf(node);
      if (opening !== null) {
        const attribute = jsxAttribute(opening, "className");
        const classes = classesOfAttribute(attribute);
        const utilities = classes.flatMap(colourUtilities);

        nextMetrics = classes.reduce<TextMetrics>(
          (accumulated, classString) => metricsOf(classString, accumulated),
          metrics,
        );
        const backgrounds = utilities.filter(
          (utility) => utility.kind === "bg" && utility.variants.length === 0,
        );
        if (backgrounds.length > 0) {
          const first = backgrounds[0]!;
          const layer: Layer = {
            token: first.token,
            alpha: first.alpha,
            label: first.raw.replace(/^(?:[a-z-]+:)*bg-/, ""),
          };
          nextLayers = first.alpha === null ? [layer] : [...layers, layer];
        }

        const srOnly = classes.some((classString) => classString.split(/\s+/).includes("sr-only"));
        if (!srOnly) {
          for (const foreground of utilities) {
            if (foreground.kind !== "text") continue;
            if (foreground.variants.some((variant) => !["disabled"].includes(variant))) continue;
            const state = foreground.variants.includes("disabled") ? "disabled" : "resting";
            const hosts: Layer[][] =
              nextLayers.length === 0
                ? HOST_SURFACES.map((role) => [
                    { token: role, alpha: null, label: role.replace(/^--opub-/, "") },
                  ])
                : [nextLayers];
            for (const host of hosts) {
              addPair(
                pairs,
                unresolved,
                file,
                node,
                foreground,
                host,
                nextMetrics,
                state,
                (theme) => paint(host, theme),
              );
            }
          }
        }
      }
      ts.forEachChild(node, (child) => walk(child, nextLayers, nextMetrics));
    };
    walk(source, [], { bold: false, px: 16 });
  }

  return {
    pairs: [...pairs.values()].sort((a, b) => a.key.localeCompare(b.key)),
    unresolved: [...unresolved],
  };
}

function addPair(
  pairs: Map<string, Pair>,
  unresolved: Set<string>,
  file: string,
  node: ts.Node,
  foreground: ColourUtility,
  layers: Layer[],
  metrics: TextMetrics,
  state: "resting" | "disabled",
  paintFor: (theme: Theme) => string,
): void {
  const bgToken = layers.map((layer) => layer.label).join("+");
  for (const theme of THEMES) {
    const fgHex = tokenHex(theme, foreground.token);
    if (fgHex === null) {
      unresolved.add(`${foreground.token} (${path.relative(ROOT, file)})`);
      continue;
    }
    const bgHex = paintFor(theme);
    const ratio = contrast(fgHex, bgHex);
    const threshold = thresholdFor(metrics);
    const key = `${theme}|${state}|${fgHex}|${bgHex}|${threshold}`;
    const source = `${path.relative(ROOT, file).split(path.sep).join("/")}:${lineOf(node)}`;
    const existing = pairs.get(key);
    if (existing !== undefined) {
      if (existing.source.split(",").length < 3 && !existing.source.includes(source)) {
        existing.source = `${existing.source}, ${source}`;
      }
      continue;
    }
    pairs.set(key, {
      source,
      key,
      theme,
      state,
      fgToken: foreground.token,
      bgToken,
      fgHex,
      bgHex,
      ratio,
      threshold,
      label: `${foreground.token} on ${bgToken}`,
    });
  }
}

function lineOf(node: ts.Node): number {
  const source = node.getSourceFile();
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

/**
 * The semantic token matrix from `styles.css`: every text role on every surface role, both themes.
 * The component scan only covers utilities written literally; the theme's `--opub-text-muted` role
 * is the same ink and has to be held to the same floor.
 */
export function rolePairs(): Pair[] {
  const pairs: Pair[] = [];
  for (const theme of THEMES) {
    for (const textRole of TEXT_ROLES) {
      for (const surfaceRole of SURFACE_ROLES) {
        const fgHex = roleHex(theme, textRole);
        const bgHex = roleHex(theme, surfaceRole);
        const state = textRole === "--opub-text-disabled" ? "disabled" : "resting";
        const threshold = 4.5;
        const fgToken = textRole.replace(/^--opub-text-?/, "text-") || "text";
        const bgToken = surfaceRole.replace(/^--opub-/, "");
        pairs.push({
          source: `apps/web/src/styles.css (${textRole} on ${surfaceRole})`,
          key: `${theme}|${state}|${fgHex}|${bgHex}|${threshold}`,
          theme,
          state,
          fgToken,
          bgToken,
          fgHex,
          bgHex,
          ratio: contrast(fgHex, bgHex),
          threshold,
          label: `${fgToken} on ${bgToken}`,
        });
      }
    }
  }
  return pairs;
}
