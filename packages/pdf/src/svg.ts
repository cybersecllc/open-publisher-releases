/**
 * SVG support: sanitisation plus a **vector** renderer for a small, documented subset.
 *
 * # Why vector, not raster
 *
 * `packages/pdf/src` must stay browser-safe: it may not touch `node:*`, and it has no canvas.
 * Rasterising an SVG therefore has no portable implementation here, so an SVG asset is drawn as
 * PDF vector geometry. Text inside an SVG is *not* reproduced (no SVG font subsetting); it is
 * refused per element with a warning, never faked with an incorrect glyph.
 *
 * # Supported subset
 *
 * Elements (case-insensitive): `svg`, `g`, `title`, `desc`, `defs`, `rect`, `circle`, `ellipse`,
 * `line`, `polyline`, `polygon`, `path`. Everything else — `text`, `tspan`, `use`, `image`,
 * gradients, `clipPath`, `mask`, `filter`, `pattern`, `marker`, `style`, `switch`, `symbol`, … —
 * is safe but unsupported: the element and its subtree are skipped with a `svg-unsupported`
 * warning, so the rest of the drawing still paints.
 *
 * `path` supports straight segments only: `M/m`, `L/l`, `H/h`, `V/v`, `Z/z`. A path that uses a
 * curve or arc command (`C c S s Q q T t A a`) is skipped with a warning; approximating curves here
 * would be a second geometry source that could disagree with the canvas.
 *
 * Paint: `fill`, `stroke`, `stroke-width`, `fill-opacity`, `stroke-opacity`, `opacity`, inherited
 * through `<g>` per SVG. Colours: `#RGB`, `#RRGGBB`, a short named table, `rgb(r,g,b)`, `none`,
 * `transparent`, `currentColor` (= black, since the exporter has no CSS cascade). Other colour
 * syntaxes are skipped with a warning.
 *
 * Root: `viewBox` sets the user-space box (fallback: `width`/`height`). `preserveAspectRatio`
 * supports the `meet` default, `slice` and `none`, all with centre alignment; any other alignment
 * keyword is warned about and treated as centred. `transform`, `style`, dash patterns, markers,
 * clip paths, masks and filters are refused per element (warning + skip), because silently ignoring
 * them would paint the wrong picture.
 *
 * # Refusal rules (hard errors)
 *
 * A dangerous document is rejected with {@link SvgError}, never sanitised into something else:
 *
 *   - any `script` element (`svg-script`) or `foreignObject` (`svg-foreign-object`);
 *   - any SMIL animation element — `animate`, `set`, `animateTransform`, `animateMotion`
 *     (`svg-animation`) — because an animation can rewrite `href` after the safety walk;
 *   - any event-handler attribute `on*` (`svg-event-handler`);
 *   - `href` / `xlink:href` to an external resource, or a `url()` that is not a same-document
 *     `#fragment` (`svg-external-reference`);
 *   - `javascript:` / `vbscript:` URLs, and `data:` URLs whose media type is a script/document
 *     (`svg-unsafe-url`) — checked on every semicolon-delimited segment of a `values` / `to` /
 *     `from` / `by` list, not only on the leading one;
 *   - a `DOCTYPE` declaration (entity-expansion attacks; `svg-doctype`);
 *   - malformed XML, an over-long document or over-deep nesting (`svg-malformed` / `svg-too-large`).
 *
 * The caller (`objects.ts`) turns a thrown `SvgError` into a `svg-rejected` export warning and
 * paints nothing for that asset, so one bad icon never crashes an export.
 *
 * Determinism: parsing and painting read no clock and no random source; shapes paint in document
 * order; the same SVG bytes always produce the same operators.
 */
import {
  clip,
  endPath,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  rgb,
  type PDFPage,
} from "pdf-lib";

/** Hard limits that keep a hostile document from exhausting the parser. */
const MAX_SOURCE_BYTES = 1_000_000;
const MAX_DEPTH = 64;
const MAX_ELEMENTS = 20_000;

/** Codes carried by {@link SvgError}. Every code names one refusal rule. */
export type SvgErrorCode =
  | "svg-malformed"
  | "svg-too-large"
  | "svg-doctype"
  | "svg-animation"
  | "svg-script"
  | "svg-event-handler"
  | "svg-foreign-object"
  | "svg-external-reference"
  | "svg-unsafe-url"
  | "svg-style"
  | "svg-stylesheet"
  | "svg-illegal-character";

/** Raised when an SVG is unsafe or unparseable. Carries a stable, documented `code`. */
export class SvgError extends Error {
  readonly code: SvgErrorCode;

  constructor(code: SvgErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "SvgError";
    this.code = code;
  }
}

/** A safe-but-unsupported construct that was skipped. Never thrown. */
export interface SvgWarning {
  readonly code: "svg-unsupported";
  readonly message: string;
}

/** Result of {@link sanitizeSvg}: the paint-ready scene (or `null`) plus every skip. */
export interface SvgSanitizeResult {
  readonly scene: SvgScene | null;
  readonly warnings: readonly SvgWarning[];
}

export interface SvgPoint {
  readonly x: number;
  readonly y: number;
}

/** User-space box named by `viewBox` (or by `width`/`height` when there is no `viewBox`). */
export interface SvgViewBox {
  readonly minX: number;
  readonly minY: number;
  readonly width: number;
  readonly height: number;
}

export interface SvgColour {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/** One resolved fill or stroke: a colour plus its own alpha. */
export interface SvgPaint {
  readonly colour: SvgColour;
  readonly opacity: number;
}

/** `meet` letterboxes, `slice` crops, `none` stretches — all centred. */
export type SvgPreserveAspectRatio = "meet" | "slice" | "none";

export type SvgSegment =
  | { readonly kind: "move"; readonly x: number; readonly y: number }
  | { readonly kind: "line"; readonly x: number; readonly y: number }
  | { readonly kind: "close" };

export type SvgGeometry =
  | {
      readonly kind: "rect";
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly kind: "ellipse";
      readonly cx: number;
      readonly cy: number;
      readonly rx: number;
      readonly ry: number;
    }
  | {
      readonly kind: "line";
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
    }
  | { readonly kind: "polyline"; readonly points: readonly SvgPoint[]; readonly closed: boolean }
  | { readonly kind: "path"; readonly segments: readonly SvgSegment[] };

/** One paintable primitive in user space, with its fully resolved paint. */
export interface SvgShape {
  readonly geometry: SvgGeometry;
  readonly fill: SvgPaint | null;
  readonly stroke: SvgPaint | null;
  /** In user units; 0 means no stroke. */
  readonly strokeWidth: number;
}

/** A sanitised, paint-ready drawing. */
export interface SvgScene {
  readonly viewBox: SvgViewBox;
  readonly preserveAspectRatio: SvgPreserveAspectRatio;
  readonly shapes: readonly SvgShape[];
}

// ---------------------------------------------------------------------------------------------
// XML parsing (elements and attributes only — text content is never rendered)
// ---------------------------------------------------------------------------------------------

interface XmlAttribute {
  readonly name: string;
  readonly value: string;
}

interface XmlElement {
  readonly name: string;
  readonly attributes: readonly XmlAttribute[];
  readonly children: readonly XmlElement[];
}

const NAME_START = /[A-Za-z_:]/;
const NAME_CHAR = /[A-Za-z0-9_:.-]/;

class XmlParser {
  private index = 0;
  private elements = 0;

  constructor(private readonly source: string) {}

  parseDocument(): XmlElement {
    this.skipMisc();
    this.skipWhitespace();
    const root = this.parseElement(0);
    this.skipMisc();
    this.skipWhitespace();
    if (this.index < this.source.length) {
      throw new SvgError("svg-malformed", "unexpected content after the root element");
    }
    return root;
  }

  /** Skips whitespace, comments and processing instructions; rejects a DOCTYPE. */
  private skipMisc(): void {
    for (;;) {
      this.skipWhitespace();
      if (this.source.startsWith("<!--", this.index)) {
        this.skipUntil("-->", "unterminated comment");
        continue;
      }
      if (this.source.startsWith("<?", this.index)) {
        const end = this.source.indexOf("?>", this.index);
        if (end === -1) throw new SvgError("svg-malformed", "unterminated processing instruction");
        const target = this.source
          .slice(this.index + 2, end)
          .trim()
          .split(/\s+/, 1)[0]
          ?.toLowerCase();
        // A stylesheet PI can pull in external CSS that the sanitiser never sees.
        if (target === "xml-stylesheet") {
          throw new SvgError("svg-stylesheet", "<?xml-stylesheet?> is not allowed");
        }
        this.index = end + 2;
        continue;
      }
      // XML keyword matching is case-insensitive: `<!DoCtYpE` declares just as much as `<!DOCTYPE`.
      if (this.source.slice(this.index, this.index + 9).toLowerCase() === "<!doctype") {
        throw new SvgError("svg-doctype", "DOCTYPE declarations are not allowed");
      }
      if (this.source.startsWith("<![CDATA[", this.index)) {
        this.skipUntil("]]>", "unterminated CDATA section");
        continue;
      }
      return;
    }
  }

  private skipUntil(terminator: string, detail: string): void {
    const end = this.source.indexOf(terminator, this.index);
    if (end === -1) throw new SvgError("svg-malformed", detail);
    this.index = end + terminator.length;
  }

  private skipWhitespace(): void {
    while (this.index < this.source.length && /\s/.test(this.source[this.index] as string)) {
      this.index += 1;
    }
  }

  private parseElement(depth: number): XmlElement {
    if (depth > MAX_DEPTH) throw new SvgError("svg-malformed", "nesting is too deep");
    this.elements += 1;
    if (this.elements > MAX_ELEMENTS) {
      throw new SvgError("svg-too-large", `more than ${MAX_ELEMENTS} elements`);
    }
    if (this.source[this.index] !== "<") {
      throw new SvgError("svg-malformed", "expected an element");
    }
    this.index += 1;

    const name = this.parseName();
    const attributes: XmlAttribute[] = [];
    for (;;) {
      this.skipWhitespace();
      if (this.source.startsWith("/>", this.index)) {
        this.index += 2;
        return { name, attributes, children: [] };
      }
      if (this.source[this.index] === ">") {
        this.index += 1;
        break;
      }
      attributes.push(this.parseAttribute());
    }

    const children: XmlElement[] = [];
    for (;;) {
      this.skipMisc();
      if (this.index >= this.source.length) {
        throw new SvgError("svg-malformed", `element <${name}> is not closed`);
      }
      if (this.source.startsWith("</", this.index)) {
        this.index += 2;
        const closing = this.parseName();
        if (closing !== name) {
          throw new SvgError("svg-malformed", `<${name}> closed by </${closing}>`);
        }
        this.skipWhitespace();
        if (this.source[this.index] !== ">") {
          throw new SvgError("svg-malformed", `expected ">" after </${closing}`);
        }
        this.index += 1;
        return { name, attributes, children };
      }
      if (this.source[this.index] === "<") {
        children.push(this.parseElement(depth + 1));
      } else {
        // Character data is not rendered, so it is skipped — but it must still be well-formed.
        this.skipText();
      }
    }
  }

  private skipText(): void {
    const end = this.source.indexOf("<", this.index);
    if (end === -1) throw new SvgError("svg-malformed", "unterminated text content");
    const text = this.source.slice(this.index, end);
    for (const ch of text) {
      const codePoint = ch.codePointAt(0) as number;
      if (!isLegalXmlCodePoint(codePoint)) {
        throw new SvgError(
          "svg-illegal-character",
          `character data contains an XML-illegal character U+${codePoint.toString(16)}`,
        );
      }
    }
    // Character data is not rendered, but a numeric reference must still name a legal code point:
    // `&#x00;` inside a <title> was skipped raw and accepted.
    for (const match of text.matchAll(/&#(x[0-9a-fA-F]+|[0-9]+);/g)) {
      const body = match[1] as string;
      const codePoint = body.startsWith("x")
        ? Number.parseInt(body.slice(1), 16)
        : Number.parseInt(body, 10);
      if (!Number.isFinite(codePoint) || !isLegalXmlCodePoint(codePoint)) {
        throw new SvgError(
          "svg-illegal-character",
          `character data references an XML-illegal code point &#${body};`,
        );
      }
    }
    this.index = end;
  }

  private parseName(): string {
    const start = this.index;
    const first = this.source[this.index];
    if (first === undefined || !NAME_START.test(first)) {
      throw new SvgError("svg-malformed", "expected a name");
    }
    this.index += 1;
    while (this.index < this.source.length) {
      const char = this.source[this.index] as string;
      if (!NAME_CHAR.test(char)) break;
      this.index += 1;
    }
    return this.source.slice(start, this.index);
  }

  private parseAttribute(): XmlAttribute {
    const name = this.parseName();
    this.skipWhitespace();
    if (this.source[this.index] !== "=") {
      throw new SvgError("svg-malformed", `attribute "${name}" has no value`);
    }
    this.index += 1;
    this.skipWhitespace();
    const quote = this.source[this.index];
    if (quote !== '"' && quote !== "'") {
      throw new SvgError("svg-malformed", `attribute "${name}" is not quoted`);
    }
    this.index += 1;
    const end = this.source.indexOf(quote, this.index);
    if (end === -1) throw new SvgError("svg-malformed", `attribute "${name}" is not closed`);
    const raw = this.source.slice(this.index, end);
    if (raw.includes("<")) throw new SvgError("svg-malformed", `attribute "${name}" contains "<"`);
    for (const ch of raw) {
      const codePoint = ch.codePointAt(0) as number;
      if (!isLegalXmlCodePoint(codePoint)) {
        throw new SvgError(
          "svg-illegal-character",
          `attribute "${name}" contains an XML-illegal character U+${codePoint.toString(16)}`,
        );
      }
    }
    this.index = end + 1;
    return { name, value: decodeEntities(raw) };
  }
}

/** Decodes the five predefined XML entities and numeric references; unknown ones are refused. */
function decodeEntities(value: string): string {
  if (!value.includes("&")) return value;
  let out = "";
  let index = 0;
  while (index < value.length) {
    const ampersand = value.indexOf("&", index);
    if (ampersand === -1) {
      out += value.slice(index);
      break;
    }
    out += value.slice(index, ampersand);
    const semicolon = value.indexOf(";", ampersand);
    if (semicolon === -1) throw new SvgError("svg-malformed", "unterminated entity reference");
    const body = value.slice(ampersand + 1, semicolon);
    out += decodeEntity(body);
    index = semicolon + 1;
  }
  return out;
}

function decodeEntity(body: string): string {
  switch (body) {
    case "amp":
      return "&";
    case "lt":
      return "<";
    case "gt":
      return ">";
    case "quot":
      return '"';
    case "apos":
      return "'";
  }
  const numeric = /^#(?:x([0-9a-fA-F]+)|([0-9]+))$/.exec(body);
  if (numeric === null) throw new SvgError("svg-malformed", `unknown entity "&${body};"`);
  const codePoint = Number.parseInt((numeric[1] ?? numeric[2]) as string, numeric[1] ? 16 : 10);
  if (!Number.isFinite(codePoint) || !isLegalXmlCodePoint(codePoint)) {
    throw new SvgError("svg-illegal-character", `"&${body};" is not a legal XML character`);
  }
  return String.fromCodePoint(codePoint);
}

/** XML 1.0 character range: tab, LF, CR, then the printable planes. */
function isLegalXmlCodePoint(codePoint: number): boolean {
  return (
    codePoint === 0x9 ||
    codePoint === 0xa ||
    codePoint === 0xd ||
    (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
    (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
    (codePoint >= 0x10000 && codePoint <= 0x10ffff)
  );
}

// ---------------------------------------------------------------------------------------------
// Safety walk
// ---------------------------------------------------------------------------------------------

/** The part of an XML name after a namespace prefix: `svg:script` → `script`. */
function localName(name: string): string {
  const colon = name.lastIndexOf(":");
  return (colon === -1 ? name : name.slice(colon + 1)).toLowerCase();
}

/**
 * SMIL animation elements. Refused, not skipped: an `animate`/`set` element can retarget `href` or
 * an event handler *after* this walk has approved the document, so a document that only drops the
 * element from the PDF scene would still animate in a browser.
 */
const ANIMATION_ELEMENTS = new Set(["animate", "set", "animatetransform", "animatemotion"]);

/**
 * Attributes that carry a `;`-delimited list of values, one per animation keyframe.
 *
 * Their URL scheme matters per segment, not once at the start: `values="0;javascript:alert(1)"`
 * begins innocently and only the second segment is executable.
 */
const ANIMATION_LIST_ATTRIBUTES = new Set(["values", "to", "from", "by"]);

/** Rejects dangerous constructs anywhere in the tree, before anything is interpreted. */
function assertSafe(element: XmlElement, path: string): void {
  // Namespace prefixes are not a security boundary: compare on the local name only.
  const name = localName(element.name);
  const here = `${path}/${name}`;
  if (name === "script") throw new SvgError("svg-script", `<script> is not allowed`);
  if (name === "foreignobject") {
    throw new SvgError("svg-foreign-object", "<foreignObject> is not allowed");
  }
  if (name === "style") {
    throw new SvgError("svg-style", "<style> is not allowed; inline CSS is never interpreted");
  }
  if (ANIMATION_ELEMENTS.has(name)) {
    throw new SvgError(
      "svg-animation",
      `<${name}> is not allowed; SMIL animation can rewrite a checked attribute`,
    );
  }

  for (const attribute of element.attributes) {
    assertSafeAttribute(attribute, name);
  }
  for (const child of element.children) assertSafe(child, here);
}

function assertSafeAttribute(attribute: XmlAttribute, elementName: string): void {
  const name = localName(attribute.name);
  const value = attribute.value.trim();
  // CSS escapes hide a function name from a raw-text scan (`u\72 l(...)` is `url(...)`).
  const probe = unescapeCss(value);
  const probeLower = probe.trim().toLowerCase();

  if (/^on[a-z]+$/.test(name)) {
    throw new SvgError(
      "svg-event-handler",
      `event handler "${attribute.name}" on <${elementName}> is not allowed`,
    );
  }
  if (name === "href" || name === "src") {
    assertSafeReference(attribute.name, value, elementName);
  }
  if (/url\s*\(/i.test(probe)) assertSafeUrlFunctions(probe, elementName);
  if (/^(javascript|vbscript):/.test(probeLower)) {
    throw new SvgError("svg-unsafe-url", `"${attribute.name}" uses an executable URL scheme`);
  }
  // A list value hides its scheme behind a semicolon, and a leading-only check would pass
  // `values="0; 1;javascript:alert(1)"`. Every segment is inspected; the count is asserted so a
  // delimiter the splitter does not account for is a refusal, not a silent pass.
  assertSafeSchemeSegments(attribute, elementName, ANIMATION_LIST_ATTRIBUTES.has(name));
}

/**
 * Checks every `;`-delimited segment of an attribute for an executable URL scheme.
 *
 * `data:` is refused outright only for the animation list attributes (`values` / `to` / `from` /
 * `by`), where a raster `data:` URL has no legitimate role; elsewhere a `data:` segment is left to
 * {@link assertSafeReference}. The segment count is compared before returning, so a value that
 * yields an unexpected split refuses instead of slipping through unaccounted for.
 */
function assertSafeSchemeSegments(
  attribute: XmlAttribute,
  elementName: string,
  refuseDataScheme: boolean,
): void {
  const segments = attribute.value.split(";");
  let inspected = 0;
  for (const segment of segments) {
    const probe = unescapeCss(segment).trim().toLowerCase();
    const scheme = /^([a-z][a-z0-9+.-]*)\s*:/.exec(probe)?.[1];
    if (scheme !== undefined) {
      const executable = scheme === "javascript" || scheme === "vbscript";
      if (executable || (refuseDataScheme && scheme === "data")) {
        throw new SvgError(
          "svg-unsafe-url",
          `"${attribute.name}" on <${elementName}> has a segment using the "${scheme}:" scheme`,
        );
      }
    }
    inspected += 1;
  }
  if (inspected !== segments.length) {
    throw new SvgError(
      "svg-unsafe-url",
      `"${attribute.name}" on <${elementName}> could not be fully accounted for`,
    );
  }
}

/** Resolves CSS backslash escapes, which must not be able to disguise a `url(` or a scheme. */
function unescapeCss(input: string): string {
  if (!input.includes("\\")) return input;
  return input.replace(
    /\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|(\r\n|[\s\S]))/g,
    (_match, hex, char) => {
      if (typeof hex === "string") {
        const codePoint = Number.parseInt(hex, 16);
        if (!Number.isFinite(codePoint) || !isLegalXmlCodePoint(codePoint)) return "\uFFFD";
        return String.fromCodePoint(codePoint);
      }
      // An escaped newline is a line continuation and contributes nothing — CRLF, LF, CR and FF
      // alike (a lone LF used to leave "u\nrl(", which no longer read as url( after unescaping).
      return char === "\r\n" || char === "\n" || char === "\r" || char === "\f"
        ? ""
        : (char as string);
    },
  );
}

/** Only same-document `#fragment` references (and inert image `data:` URLs) are accepted. */
function assertSafeReference(name: string, value: string, elementName: string): void {
  const lower = value.toLowerCase();
  if (value.startsWith("#")) return;
  if (/^(javascript|vbscript):/.test(lower)) {
    throw new SvgError("svg-unsafe-url", `"${name}" uses an executable URL scheme`);
  }
  if (lower === "" || lower === "about:blank") return;
  if (lower.startsWith("data:")) {
    if (!isInertDataUrl(lower)) {
      throw new SvgError(
        "svg-unsafe-url",
        `"${name}" is a data URL that is not an inert raster image`,
      );
    }
    return;
  }
  throw new SvgError(
    "svg-external-reference",
    `"${name}" on <${elementName}> references an external resource`,
  );
}

function assertSafeUrlFunctions(value: string, elementName: string): void {
  // Linear scan, not a regular expression: the previous matcher re-scanned the value from every
  // start position (`[\s\S]*?` plus a backreference), so a hostile attribute of `url(` openers or
  // spaces took minutes. This walk visits each character once and validates every `url(` it finds;
  // a `url(` that never closes is an external-reference refusal, exactly as before.
  const lowerValue = value.toLowerCase();
  let index = 0;
  while (index < value.length) {
    const opener = lowerValue.indexOf("url", index);
    if (opener === -1) return;
    let cursor = opener + 3;
    cursor = skipSpace(value, cursor);
    if (value[cursor] !== "(") {
      // `url` followed by something else is ordinary text; resume just after the word.
      index = opener + 3;
      continue;
    }
    cursor = skipSpace(value, cursor + 1);

    const quote = value[cursor];
    let target: string;
    if (quote === "'" || quote === '"') {
      const closeQuote = value.indexOf(quote, cursor + 1);
      if (closeQuote === -1) {
        throw new SvgError(
          "svg-external-reference",
          `unterminated url( in an attribute on <${elementName}>`,
        );
      }
      target = value.slice(cursor + 1, closeQuote);
      cursor = skipSpace(value, closeQuote + 1);
      if (value[cursor] !== ")") {
        throw new SvgError(
          "svg-external-reference",
          `unterminated url( in an attribute on <${elementName}>`,
        );
      }
    } else {
      const closeParen = value.indexOf(")", cursor);
      if (closeParen === -1) {
        throw new SvgError(
          "svg-external-reference",
          `unterminated url( in an attribute on <${elementName}>`,
        );
      }
      target = value.slice(cursor, closeParen);
      cursor = closeParen;
    }

    const trimmed = target.trim();
    if (trimmed !== "" && !trimmed.startsWith("#")) {
      const lower = trimmed.toLowerCase();
      if (!(lower.startsWith("data:") && isInertDataUrl(lower))) {
        const code = lower.startsWith("data:") ? "svg-unsafe-url" : "svg-external-reference";
        throw new SvgError(code, `url(${trimmed}) on <${elementName}> is not a local reference`);
      }
    }
    // Continue after the closing parenthesis: every opener is visited once, so the walk is O(N).
    index = cursor + 1;
  }
}

/** Advances past CSS whitespace, which is what may sit inside or around `url(`. */
function skipSpace(value: string, index: number): number {
  let cursor = index;
  while (cursor < value.length && /\s/.test(value[cursor] as string)) cursor += 1;
  return cursor;
}

/**
 * True only for `data:` URLs whose media type is an inert raster image.
 *
 * An allowlist, not a denylist: `text/xml`, `text/html` and `image/svg+xml` can all carry script.
 */
function isInertDataUrl(lower: string): boolean {
  return /^data:\s*image\/(?:png|jpe?g|gif|webp|bmp|avif|tiff?|x-icon|x-ms-bmp)(?:[;,]|$)/.test(
    lower,
  );
}

// ---------------------------------------------------------------------------------------------
// Sanitise → scene
// ---------------------------------------------------------------------------------------------

/** Validates and normalises SVG source. Throws {@link SvgError} for anything unsafe. */
export function sanitizeSvg(source: string | Uint8Array): SvgSanitizeResult {
  const text = typeof source === "string" ? source : decodeText(source);
  if (text.length > MAX_SOURCE_BYTES) {
    throw new SvgError("svg-too-large", `${text.length} characters exceeds ${MAX_SOURCE_BYTES}`);
  }
  if (text.trim() === "") throw new SvgError("svg-malformed", "the document is empty");

  const root = new XmlParser(text).parseDocument();
  assertSafe(root, "");
  if (root.name.toLowerCase() !== "svg") {
    throw new SvgError("svg-malformed", `the root element is <${root.name}>, not <svg>`);
  }

  const warnings: SvgWarning[] = [];
  const rootBox = readViewBox(root);
  if (rootBox === null) {
    warnings.push({
      code: "svg-unsupported",
      message: "<svg> has neither a usable viewBox nor width/height; nothing can be placed",
    });
    return { scene: null, warnings };
  }

  // The root is a real style context: its fill/stroke/opacity inherit, and its
  // style/transform/filter are refused rather than silently ignored.
  const rootBlocked = blockingAttribute(root);
  if (rootBlocked !== null) {
    warnings.push({
      code: "svg-unsupported",
      message: `root <svg> uses unsupported attribute "${rootBlocked}" and was skipped`,
    });
    return { scene: null, warnings };
  }
  const rootStyle = resolveStyle(root, DEFAULT_STYLE, "svg", warnings);
  if (rootStyle === null) return { scene: null, warnings };

  const shapes: SvgShape[] = [];
  for (const child of root.children) {
    buildElement(child, rootStyle, rootStyle, shapes, warnings);
  }

  return {
    scene: {
      viewBox: rootBox.box,
      preserveAspectRatio: readPreserveAspectRatio(root, warnings),
      shapes,
    },
    warnings,
  };
}

function decodeText(bytes: Uint8Array): string {
  let start = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(start));
}

interface StyleContext {
  readonly fill: SvgPaint | null;
  readonly stroke: SvgPaint | null;
  readonly strokeWidth: number;
}

const BLACK: SvgColour = { r: 0, g: 0, b: 0 };

const DEFAULT_STYLE: StyleContext = {
  fill: { colour: BLACK, opacity: 1 },
  stroke: null,
  strokeWidth: 1,
};

/** Elements whose subtree is never rendered; `defs` only defines reusable content. */
const IGNORED_ELEMENTS = new Set(["title", "desc", "defs"]);

/** Elements we know about but do not implement. They warn once and skip their subtree. */
const UNSUPPORTED_ELEMENTS = new Set([
  "text",
  "tspan",
  "textpath",
  "use",
  "image",
  "switch",
  "symbol",
  "style",
  "lineargradient",
  "radialgradient",
  "stop",
  "pattern",
  "clippath",
  "mask",
  "filter",
  "marker",
  "pathmeasure",
]);

/** Attributes that change geometry or paint in ways we cannot reproduce; presence skips the element. */
const UNSUPPORTED_ATTRIBUTES = new Set([
  "style",
  "transform",
  "clip-path",
  "clip-rule",
  "mask",
  "filter",
  "marker",
  "marker-start",
  "marker-mid",
  "marker-end",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "vector-effect",
  "paint-order",
  "shape-rendering",
  "color-interpolation",
]);

function buildElement(
  element: XmlElement,
  inherited: StyleContext,
  _rootContext: StyleContext,
  out: SvgShape[],
  warnings: SvgWarning[],
): void {
  const name = element.name.toLowerCase();

  if (IGNORED_ELEMENTS.has(name)) return;
  if (
    UNSUPPORTED_ELEMENTS.has(name) ||
    (!isWhitelistedShape(name) && name !== "g" && name !== "svg")
  ) {
    warnings.push({
      code: "svg-unsupported",
      message: `<${name}> is not supported and was skipped`,
    });
    return;
  }
  const blocked = blockingAttribute(element);
  if (blocked !== null) {
    warnings.push({
      code: "svg-unsupported",
      message: `<${name}> uses unsupported attribute "${blocked}" and was skipped`,
    });
    return;
  }
  if (name === "svg") {
    warnings.push({
      code: "svg-unsupported",
      message: "nested <svg> is not supported and was skipped",
    });
    return;
  }

  const style = resolveStyle(element, inherited, name, warnings);
  if (style === null) return;

  if (name === "g") {
    for (const child of element.children) buildElement(child, style, style, out, warnings);
    return;
  }

  const geometry = readGeometry(element, name, warnings);
  if (geometry === null) return;
  out.push({ geometry, fill: style.fill, stroke: style.stroke, strokeWidth: style.strokeWidth });
}

function isWhitelistedShape(name: string): boolean {
  return (
    name === "rect" ||
    name === "circle" ||
    name === "ellipse" ||
    name === "line" ||
    name === "polyline" ||
    name === "polygon" ||
    name === "path"
  );
}

function blockingAttribute(element: XmlElement): string | null {
  for (const attribute of element.attributes) {
    const name = attribute.name.toLowerCase();
    if (UNSUPPORTED_ATTRIBUTES.has(name)) return attribute.name;
    if (name === "fill-rule" && attribute.value.trim().toLowerCase() === "evenodd") {
      return attribute.name;
    }
  }
  return null;
}

/** `undefined` means "attribute absent"; `null` means "present but malformed" (warn + skip). */
function attributeOf(element: XmlElement, name: string): string | undefined {
  for (const attribute of element.attributes) {
    if (attribute.name.toLowerCase() === name) return attribute.value;
  }
  return undefined;
}

function parseLength(raw: string): number | null {
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(px)?\s*$/.exec(raw);
  if (match === null) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function readLength(
  element: XmlElement,
  name: string,
  fallback: number,
): { readonly ok: true; readonly value: number } | { readonly ok: false } {
  const raw = attributeOf(element, name);
  if (raw === undefined) return { ok: true, value: fallback };
  const value = parseLength(raw);
  return value === null ? { ok: false } : { ok: true, value };
}

function resolveStyle(
  element: XmlElement,
  inherited: StyleContext,
  name: string,
  warnings: SvgWarning[],
): StyleContext | null {
  const rawFill = attributeOf(element, "fill");
  const rawStroke = attributeOf(element, "stroke");
  const rawWidth = attributeOf(element, "stroke-width");
  const rawFillOpacity = attributeOf(element, "fill-opacity");
  const rawStrokeOpacity = attributeOf(element, "stroke-opacity");
  const rawOpacity = attributeOf(element, "opacity");

  const skip = (detail: string): null => {
    warnings.push({ code: "svg-unsupported", message: `<${name}> ${detail} and was skipped` });
    return null;
  };

  let fill = inherited.fill;
  if (rawFill !== undefined) {
    const paint = parsePaint(rawFill);
    if (paint === undefined) return skip(`uses unsupported fill "${rawFill}"`);
    fill = paint;
  }
  let stroke = inherited.stroke;
  if (rawStroke !== undefined) {
    const paint = parsePaint(rawStroke);
    if (paint === undefined) return skip(`uses unsupported stroke "${rawStroke}"`);
    stroke = paint;
  }
  let strokeWidth = inherited.strokeWidth;
  if (rawWidth !== undefined) {
    const parsed = parseLength(rawWidth);
    if (parsed === null || parsed < 0) return skip(`has malformed stroke-width "${rawWidth}"`);
    strokeWidth = parsed;
  }

  const fillOpacity = readOpacity(rawFillOpacity);
  const strokeOpacity = readOpacity(rawStrokeOpacity);
  const opacity = readOpacity(rawOpacity);
  if (fillOpacity === null || strokeOpacity === null || opacity === null) {
    return skip("has a malformed opacity value");
  }

  return {
    fill: scalePaint(fill, fillOpacity * opacity),
    stroke: strokeWidth > 0 ? scalePaint(stroke, strokeOpacity * opacity) : null,
    strokeWidth,
  };
}

/** `undefined` = absent (1); `null` = malformed. */
function readOpacity(raw: string | undefined): number | null {
  if (raw === undefined) return 1;
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(%?)\s*$/.exec(raw);
  if (match === null) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  const scaled = match[2] === "%" ? value / 100 : value;
  return Math.min(1, Math.max(0, scaled));
}

function scalePaint(paint: SvgPaint | null, factor: number): SvgPaint | null {
  if (paint === null) return null;
  const opacity = Math.min(1, Math.max(0, paint.opacity * factor));
  return opacity > 0 ? { colour: paint.colour, opacity } : null;
}

/** `undefined` = unsupported colour syntax (caller warns and skips the element). */
function parsePaint(raw: string): SvgPaint | null | undefined {
  const value = raw.trim();
  const lower = value.toLowerCase();
  if (lower === "none" || lower === "transparent") return null;
  const colour = lower === "currentcolor" ? BLACK : parseColour(lower);
  return colour === undefined ? undefined : { colour, opacity: 1 };
}

const NAMED_COLOURS: Readonly<Record<string, SvgColour>> = {
  black: { r: 0, g: 0, b: 0 },
  silver: { r: 0.753, g: 0.753, b: 0.753 },
  gray: { r: 0.502, g: 0.502, b: 0.502 },
  grey: { r: 0.502, g: 0.502, b: 0.502 },
  white: { r: 1, g: 1, b: 1 },
  maroon: { r: 0.502, g: 0, b: 0 },
  red: { r: 1, g: 0, b: 0 },
  purple: { r: 0.502, g: 0, b: 0.502 },
  fuchsia: { r: 1, g: 0, b: 1 },
  magenta: { r: 1, g: 0, b: 1 },
  green: { r: 0, g: 0.502, b: 0 },
  lime: { r: 0, g: 1, b: 0 },
  olive: { r: 0.502, g: 0.502, b: 0 },
  yellow: { r: 1, g: 1, b: 0 },
  navy: { r: 0, g: 0, b: 0.502 },
  blue: { r: 0, g: 0, b: 1 },
  teal: { r: 0, g: 0.502, b: 0.502 },
  aqua: { r: 0, g: 1, b: 1 },
  cyan: { r: 0, g: 1, b: 1 },
  orange: { r: 1, g: 0.647, b: 0 },
};

function parseColour(value: string): SvgColour | undefined {
  const named = NAMED_COLOURS[value];
  if (named !== undefined) return named;

  const short = /^#([0-9a-f]{3})$/.exec(value);
  if (short !== null) {
    const hex = short[1] as string;
    return {
      r: Number.parseInt(`${hex[0]}${hex[0]}`, 16) / 255,
      g: Number.parseInt(`${hex[1]}${hex[1]}`, 16) / 255,
      b: Number.parseInt(`${hex[2]}${hex[2]}`, 16) / 255,
    };
  }
  const long = /^#([0-9a-f]{6})$/.exec(value);
  if (long !== null) {
    const hex = long[1] as string;
    return {
      r: Number.parseInt(hex.slice(0, 2), 16) / 255,
      g: Number.parseInt(hex.slice(2, 4), 16) / 255,
      b: Number.parseInt(hex.slice(4, 6), 16) / 255,
    };
  }
  const functional = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(value);
  if (functional !== null) {
    const channels = functional.slice(1, 4).map((part) => Number(part));
    if (channels.every((channel) => channel <= 255)) {
      return { r: channels[0]! / 255, g: channels[1]! / 255, b: channels[2]! / 255 };
    }
  }
  return undefined;
}

function readGeometry(
  element: XmlElement,
  name: string,
  warnings: SvgWarning[],
): SvgGeometry | null {
  const fail = (detail: string): null => {
    warnings.push({ code: "svg-unsupported", message: `<${name}> ${detail} and was skipped` });
    return null;
  };

  switch (name) {
    case "rect": {
      const x = readLength(element, "x", 0);
      const y = readLength(element, "y", 0);
      const width = readLength(element, "width", 0);
      const height = readLength(element, "height", 0);
      if (!x.ok || !y.ok || !width.ok || !height.ok) return fail("has a malformed length");
      if (!(width.value > 0) || !(height.value > 0)) return fail("has no area");
      const rx = readLength(element, "rx", 0);
      const ry = readLength(element, "ry", 0);
      if (!rx.ok || !ry.ok) return fail("has malformed corner radii");
      if (rx.value > 0 || ry.value > 0) return fail("uses rounded corners");
      return { kind: "rect", x: x.value, y: y.value, width: width.value, height: height.value };
    }
    case "circle":
    case "ellipse": {
      const cx = readLength(element, "cx", 0);
      const cy = readLength(element, "cy", 0);
      if (!cx.ok || !cy.ok) return fail("has a malformed centre");
      if (name === "circle") {
        const r = readLength(element, "r", 0);
        if (!r.ok) return fail("has a malformed radius");
        if (!(r.value > 0)) return fail("has no area");
        return { kind: "ellipse", cx: cx.value, cy: cy.value, rx: r.value, ry: r.value };
      }
      const rx = readLength(element, "rx", 0);
      const ry = readLength(element, "ry", 0);
      if (!rx.ok || !ry.ok) return fail("has malformed radii");
      if (!(rx.value > 0) || !(ry.value > 0)) return fail("has no area");
      return { kind: "ellipse", cx: cx.value, cy: cy.value, rx: rx.value, ry: ry.value };
    }
    case "line": {
      const x1 = readLength(element, "x1", 0);
      const y1 = readLength(element, "y1", 0);
      const x2 = readLength(element, "x2", 0);
      const y2 = readLength(element, "y2", 0);
      if (!x1.ok || !y1.ok || !x2.ok || !y2.ok) return fail("has a malformed end point");
      return { kind: "line", x1: x1.value, y1: y1.value, x2: x2.value, y2: y2.value };
    }
    case "polyline":
    case "polygon": {
      const raw = attributeOf(element, "points");
      if (raw === undefined) return fail("has no points");
      const points = parsePointList(raw);
      if (points === null) return fail("has malformed points");
      if (points.length < (name === "polygon" ? 3 : 2)) return fail("has too few points");
      return { kind: "polyline", points, closed: name === "polygon" };
    }
    case "path": {
      const raw = attributeOf(element, "d");
      if (raw === undefined) return fail("has no path data");
      const segments = parsePathData(raw);
      if (segments === null) return fail("has malformed path data");
      if (segments.length === 0) return fail("has an empty path");
      return { kind: "path", segments };
    }
  }
  return fail("is not a recognised shape");
}

function parsePointList(raw: string): readonly SvgPoint[] | null {
  const numbers = raw
    .trim()
    .split(/[\s,]+/)
    .filter((part) => part.length > 0)
    .map((part) => parseLength(part));
  if (numbers.some((value) => value === null)) return null;
  if (numbers.length % 2 !== 0) return null;
  const points: SvgPoint[] = [];
  for (let index = 0; index < numbers.length; index += 2) {
    points.push({ x: numbers[index] as number, y: numbers[index + 1] as number });
  }
  return points;
}

const PATH_ARG_COUNTS: Readonly<Record<string, number>> = {
  m: 2,
  l: 2,
  h: 1,
  v: 1,
  z: 0,
};

const CURVE_COMMANDS = new Set(["c", "s", "q", "t", "a"]);

/**
 * Parses path data into absolute move/line/close segments.
 *
 * Returns `null` for malformed data. A curved or arc command is *not* malformed — it is unsupported
 * by this renderer — and yields `null` too, which the caller reports as a skip.
 */
function parsePathData(raw: string): readonly SvgSegment[] | null {
  const tokens = tokenisePath(raw);
  if (tokens === null) return null;

  const segments: SvgSegment[] = [];
  let cursorX = 0;
  let cursorY = 0;
  let startX = 0;
  let startY = 0;
  let command: string | null = null;
  let index = 0;
  let sawMove = false;

  while (index < tokens.length) {
    const token = tokens[index] as string;
    if (/^[A-Za-z]$/.test(token)) {
      command = token;
      index += 1;
      const letter: string = token.toLowerCase();
      if (CURVE_COMMANDS.has(letter)) return null;
      // `Z`/`z` takes no arguments, so it must emit its close immediately — a `continue`
      // that waits for a following number silently drops the closing edge at path end.
      if (letter === "z") {
        segments.push({ kind: "close" });
        cursorX = startX;
        cursorY = startY;
        command = null;
      }
      continue;
    }
    if (command === null) return null;
    const active: string = command;
    const lower: string = active.toLowerCase();
    if (!(lower in PATH_ARG_COUNTS)) return null;
    const count = PATH_ARG_COUNTS[lower] as number;
    if (index + count > tokens.length) return null;
    const args: number[] = [];
    for (let offset = 0; offset < count; offset += 1) {
      const numeric = Number(tokens[index + offset]);
      if (!Number.isFinite(numeric)) return null;
      args.push(numeric);
    }
    index += count;

    const relative: boolean = active === lower;
    if (lower === "m") {
      cursorX = relative ? cursorX + (args[0] as number) : (args[0] as number);
      cursorY = relative ? cursorY + (args[1] as number) : (args[1] as number);
      startX = cursorX;
      startY = cursorY;
      segments.push({ kind: "move", x: cursorX, y: cursorY });
      sawMove = true;
      // Extra coordinate pairs after a moveto are implicit linetos.
      command = relative ? "l" : "L";
      continue;
    }
    if (!sawMove) return null;
    if (lower === "l") {
      cursorX = relative ? cursorX + (args[0] as number) : (args[0] as number);
      cursorY = relative ? cursorY + (args[1] as number) : (args[1] as number);
      segments.push({ kind: "line", x: cursorX, y: cursorY });
    } else if (lower === "h") {
      cursorX = relative ? cursorX + (args[0] as number) : (args[0] as number);
      segments.push({ kind: "line", x: cursorX, y: cursorY });
    } else {
      cursorY = relative ? cursorY + (args[0] as number) : (args[0] as number);
      segments.push({ kind: "line", x: cursorX, y: cursorY });
    }
  }
  return segments;
}

/** One path-data number, matched in place at `lastIndex`. */
const PATH_NUMBER = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;

/**
 * Splits path data into command letters and numbers; `null` on stray characters.
 *
 * Numbers are read with a sticky (`/y`) regex whose `lastIndex` is advanced past each token, so the
 * remaining path data is never re-sliced — the previous `raw.slice(index)` copy made a long path
 * cost quadratic memory/time on engines that flatten a slice.
 */
function tokenisePath(raw: string): string[] | null {
  const tokens: string[] = [];
  let index = 0;
  while (index < raw.length) {
    const char = raw[index] as string;
    if (/[\s,]/.test(char)) {
      index += 1;
      continue;
    }
    if (/[A-Za-z]/.test(char)) {
      tokens.push(char);
      index += 1;
      continue;
    }
    PATH_NUMBER.lastIndex = index;
    const match = PATH_NUMBER.exec(raw);
    if (match === null) return null;
    tokens.push(match[0]);
    index = PATH_NUMBER.lastIndex;
  }
  return tokens;
}

function readViewBox(root: XmlElement): { readonly box: SvgViewBox } | null {
  const raw = attributeOf(root, "viewbox");
  if (raw !== undefined) {
    const parts = raw
      .trim()
      .split(/[\s,]+/)
      .filter((part) => part.length > 0)
      .map((part) => parseLength(part));
    if (parts.length === 4 && parts.every((part) => part !== null)) {
      const [minX, minY, width, height] = parts as number[];
      if ((width as number) > 0 && (height as number) > 0) {
        return {
          box: {
            minX: minX as number,
            minY: minY as number,
            width: width as number,
            height: height as number,
          },
        };
      }
    }
    return null;
  }
  const width = attributeOf(root, "width");
  const height = attributeOf(root, "height");
  if (width === undefined || height === undefined) return null;
  const parsedWidth = parseLength(width);
  const parsedHeight = parseLength(height);
  if (parsedWidth === null || parsedHeight === null || parsedWidth <= 0 || parsedHeight <= 0) {
    return null;
  }
  return { box: { minX: 0, minY: 0, width: parsedWidth, height: parsedHeight } };
}

function readPreserveAspectRatio(root: XmlElement, warnings: SvgWarning[]): SvgPreserveAspectRatio {
  const raw = attributeOf(root, "preserveaspectratio");
  if (raw === undefined) return "meet";
  const value = raw.trim().toLowerCase();
  const tokens = value.split(/\s+/);
  const align = tokens[0] ?? "xmidymid";
  const meetOrSlice = tokens[1] ?? "meet";

  if (align !== "xmidymid" && align !== "none") {
    warnings.push({
      code: "svg-unsupported",
      message: `preserveAspectRatio alignment "${align}" is not supported; xMidYMid is used`,
    });
  }
  if (align === "none") return "none";
  return meetOrSlice === "slice" ? "slice" : "meet";
}

// ---------------------------------------------------------------------------------------------
// Painting
// ---------------------------------------------------------------------------------------------

/** Where to paint a scene, in PDF coordinates (`x` left, `y` bottom, y up). */
export interface SvgPaintTarget {
  readonly page: PDFPage;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Object-level opacity, multiplied into every fill and stroke. Defaults to 1. */
  readonly alpha?: number;
}

/** Paints the scene's shapes into `target`, in document order. Never reads a clock. */
export function paintSvg(scene: SvgScene, target: SvgPaintTarget): void {
  const alpha = target.alpha ?? 1;
  if (!(target.width > 0) || !(target.height > 0) || !(alpha > 0)) return;

  const view = scene.viewBox;
  if (!(view.width > 0) || !(view.height > 0)) return;

  const scaleX = target.width / view.width;
  const scaleY = target.height / view.height;
  let scaleXUsed = scaleX;
  let scaleYUsed = scaleY;
  let offsetX = 0;
  let offsetY = 0;

  if (scene.preserveAspectRatio !== "none") {
    const uniform =
      scene.preserveAspectRatio === "slice" ? Math.max(scaleX, scaleY) : Math.min(scaleX, scaleY);
    scaleXUsed = uniform;
    scaleYUsed = uniform;
    offsetX = (target.width - view.width * uniform) / 2;
    offsetY = (target.height - view.height * uniform) / 2;
  }

  const left = target.x + offsetX;
  const top = target.y + offsetY + view.height * scaleYUsed;
  const toX = (x: number): number => left + (x - view.minX) * scaleXUsed;
  const toY = (y: number): number => top - (y - view.minY) * scaleYUsed;
  // A non-uniform scale makes a single stroke width ambiguous; the x axis is used and documented.
  const strokeScale = scaleXUsed;

  // `slice` scales past the target box by design; clip to it or the overflow paints over neighbours.
  const clipToBox = scene.preserveAspectRatio === "slice";
  if (clipToBox) {
    target.page.pushOperators(
      pushGraphicsState(),
      rectangle(target.x, target.y, target.width, target.height),
      clip(),
      endPath(),
    );
  }

  for (const shape of scene.shapes) {
    paintShape(shape, toX, toY, strokeScale, target.page, alpha);
  }

  if (clipToBox) target.page.pushOperators(popGraphicsState());
}

function paintShape(
  shape: SvgShape,
  toX: (x: number) => number,
  toY: (y: number) => number,
  strokeScale: number,
  page: PDFPage,
  alpha: number,
): void {
  const fill = shape.fill;
  const stroke = shape.stroke;
  const strokeWidth = shape.strokeWidth * strokeScale;
  if (fill === null && (stroke === null || !(strokeWidth > 0))) return;

  const geometry = shape.geometry;
  switch (geometry.kind) {
    case "rect": {
      const left = toX(geometry.x);
      const top = toY(geometry.y);
      const right = toX(geometry.x + geometry.width);
      const bottom = toY(geometry.y + geometry.height);
      page.drawRectangle({
        x: left,
        y: bottom,
        width: right - left,
        height: top - bottom,
        ...(fill === null ? {} : { color: toColour(fill), opacity: fill.opacity * alpha }),
        ...(stroke === null || !(strokeWidth > 0)
          ? {}
          : {
              borderColor: toColour(stroke),
              borderWidth: strokeWidth,
              borderOpacity: stroke.opacity * alpha,
            }),
      });
      return;
    }
    case "ellipse": {
      const centreX = toX(geometry.cx);
      const centreY = toY(geometry.cy);
      page.drawEllipse({
        x: centreX,
        y: centreY,
        xScale: toX(geometry.cx + geometry.rx) - centreX,
        yScale: centreY - toY(geometry.cy + geometry.ry),
        ...(fill === null ? {} : { color: toColour(fill), opacity: fill.opacity * alpha }),
        ...(stroke === null || !(strokeWidth > 0)
          ? {}
          : {
              borderColor: toColour(stroke),
              borderWidth: strokeWidth,
              borderOpacity: stroke.opacity * alpha,
            }),
      });
      return;
    }
    case "line": {
      if (stroke === null || !(strokeWidth > 0)) return;
      page.drawLine({
        start: { x: toX(geometry.x1), y: toY(geometry.y1) },
        end: { x: toX(geometry.x2), y: toY(geometry.y2) },
        thickness: strokeWidth,
        color: toColour(stroke),
        opacity: stroke.opacity * alpha,
      });
      return;
    }
    case "polyline":
    case "path": {
      const path = pathData(geometry, toX, toY);
      if (path === "") return;
      page.drawSvgPath(path, {
        x: 0,
        y: 0,
        ...(fill === null ? {} : { color: toColour(fill), opacity: fill.opacity * alpha }),
        ...(stroke === null || !(strokeWidth > 0)
          ? {}
          : {
              borderColor: toColour(stroke),
              borderWidth: strokeWidth,
              borderOpacity: stroke.opacity * alpha,
            }),
      });
    }
  }
}

function toColour(paint: SvgPaint): ReturnType<typeof rgb> {
  return rgb(paint.colour.r, paint.colour.g, paint.colour.b);
}

/**
 * SVG path string for pdf-lib's `drawSvgPath`, which flips its local y axis — so every point is
 * emitted in PDF coordinates with y negated, and the caller passes `x: 0, y: 0`.
 */
function pathData(
  geometry: Extract<SvgGeometry, { kind: "polyline" } | { kind: "path" }>,
  toX: (x: number) => number,
  toY: (y: number) => number,
): string {
  const point = (x: number, y: number): string => `${toX(x)} ${-toY(y)}`;
  if (geometry.kind === "polyline") {
    const first = geometry.points[0];
    if (first === undefined) return "";
    const rest = geometry.points
      .slice(1)
      .map((p) => `L ${point(p.x, p.y)}`)
      .join(" ");
    return `M ${point(first.x, first.y)}${rest === "" ? "" : ` ${rest}`}${geometry.closed ? " Z" : ""}`;
  }
  const parts: string[] = [];
  for (const segment of geometry.segments) {
    if (segment.kind === "move") parts.push(`M ${point(segment.x, segment.y)}`);
    else if (segment.kind === "line") parts.push(`L ${point(segment.x, segment.y)}`);
    else parts.push("Z");
  }
  return parts.join(" ");
}

// ---------------------------------------------------------------------------------------------
// Intrinsic size helper for the image pipeline
// ---------------------------------------------------------------------------------------------

/** The scene's user-space aspect source: its viewBox. */
export function svgIntrinsicSize(scene: SvgScene): {
  readonly width: number;
  readonly height: number;
} {
  return { width: scene.viewBox.width, height: scene.viewBox.height };
}
