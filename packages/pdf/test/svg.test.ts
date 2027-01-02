/**
 * Tests for SVG support in the exporter: sanitisation, the vector paint path, refusal warnings and
 * determinism.
 *
 * Sanitiser tests assert the named `SvgError.code` — the contract a caller branches on. Paint tests
 * read the decoded content stream back with `pdf-lib`, so they check the operators that actually
 * landed on the page rather than the exporter's internals, and the determinism checks hash two
 * complete exports.
 */
import { createHash } from "node:crypto";

import { PDFArray, PDFDocument, PDFRawStream, PDFRef, decodePDFRawStream } from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type AssetEntry, type PageObjectInput } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { exportToPdf, sanitizeSvg, SvgError, type PdfWarning } from "../src/index.js";

import { loadTestRegistry } from "./helpers.js";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function svgBytes(svg: string): Uint8Array {
  return new TextEncoder().encode(svg);
}

function svgAsset(id: string): AssetEntry {
  return {
    id,
    filename: `${id}.svg`,
    mimeType: "image/svg+xml",
    sha256: "b".repeat(64),
  };
}

function imageDoc(asset: AssetEntry, object: Partial<PageObjectInput> = {}) {
  const imageObject: PageObjectInput = {
    id: "art",
    type: "image",
    x: 100,
    y: 200,
    width: 200,
    height: 200,
    assetId: asset.id,
    fit: "contain",
    ...object,
  };
  return parseDocument({
    schemaVersion: 1,
    id: "svg-doc",
    title: "SVG",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {},
    masterPages: {},
    pages: [{ id: "pg0", objects: [imageObject] }],
    assets: { [asset.id]: asset },
  });
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The decoded content stream of page 0: literal PDF operators, in paint order. */
function contentStream(pdf: PDFDocument): string {
  const contents = pdf.getPage(0).node.Contents();
  if (contents === undefined) return "";
  const streams: PDFRawStream[] = [];
  const collect = (value: unknown): void => {
    const resolved = value instanceof PDFRef ? pdf.context.lookup(value) : value;
    if (resolved instanceof PDFRawStream) streams.push(resolved);
  };
  if (contents instanceof PDFArray) contents.asArray().forEach(collect);
  else collect(contents);
  const decoder = new TextDecoder("latin1");
  return streams.map((stream) => decoder.decode(decodePDFRawStream(stream).decode())).join("\n");
}

/** Runs the sanitiser and returns the thrown error's code, or `"none"` when it accepted the SVG. */
function rejectionCode(svg: string): string {
  try {
    sanitizeSvg(svg);
    return "none";
  } catch (error) {
    if (error instanceof SvgError) return error.code;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Sanitiser
// ---------------------------------------------------------------------------------------------

describe("SVG sanitiser", () => {
  it("rejects script elements with a named code", () => {
    expect(rejectionCode('<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>')).toBe(
      "svg-script",
    );
  });

  it("rejects event-handler attributes with a named code", () => {
    const svg =
      '<svg viewBox="0 0 10 10"><rect x="0" y="0" width="5" height="5" onload="steal()"/></svg>';
    expect(rejectionCode(svg)).toBe("svg-event-handler");
  });

  it("rejects foreignObject with a named code", () => {
    const svg =
      '<svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg"><foreignObject width="1" height="1"/></svg>';
    expect(rejectionCode(svg)).toBe("svg-foreign-object");
  });

  it("rejects external hrefs, including xlink:href and file: URLs", () => {
    const http = '<svg viewBox="0 0 10 10"><image href="https://example.com/a.png"/></svg>';
    expect(rejectionCode(http)).toBe("svg-external-reference");

    const file = '<svg viewBox="0 0 10 10"><image xlink:href="file:///etc/passwd"/></svg>';
    expect(rejectionCode(file)).toBe("svg-external-reference");

    const relative = '<svg viewBox="0 0 10 10"><image href="../art.png"/></svg>';
    expect(rejectionCode(relative)).toBe("svg-external-reference");
  });

  it("rejects script-bearing data: URLs but allows internal fragments", () => {
    const script = '<svg viewBox="0 0 10 10"><image href="data:text/html,alert(1)"/></svg>';
    expect(rejectionCode(script)).toBe("svg-unsafe-url");

    const javascript = '<svg viewBox="0 0 10 10"><image href="javascript:alert(1)"/></svg>';
    expect(rejectionCode(javascript)).toBe("svg-unsafe-url");

    const fragment = '<svg viewBox="0 0 10 10"><use href="#dot"/></svg>';
    expect(rejectionCode(fragment)).toBe("none");
  });

  it("rejects external url() references but allows internal paint servers", () => {
    const external =
      '<svg viewBox="0 0 10 10"><rect width="5" height="5" fill="url(https://x/y.svg#p)"/></svg>';
    expect(rejectionCode(external)).toBe("svg-external-reference");

    const internal = '<svg viewBox="0 0 10 10"><rect width="5" height="5" fill="url(#p)"/></svg>';
    expect(rejectionCode(internal)).toBe("none");
  });

  it("rejects a DOCTYPE and malformed markup", () => {
    const doctype =
      '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg viewBox="0 0 1 1"/>';
    expect(rejectionCode(doctype)).toBe("svg-doctype");
    expect(rejectionCode('<svg viewBox="0 0 10 10"><rect></svg>')).toBe("svg-malformed");
    expect(rejectionCode("")).toBe("svg-malformed");
  });

  // XML keywords are case-insensitive, so `<!DoCtYpE` declares a DTD just as `<!DOCTYPE` does.
  // The old check compared only the two spellings that had been typed by hand.
  it("rejects a mixed-case DOCTYPE in any position", () => {
    const mixed =
      '<!DoCtYpE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg viewBox="0 0 1 1"/>';
    expect(rejectionCode(mixed)).toBe("svg-doctype");
    expect(rejectionCode('<!doCtYpe svg><svg viewBox="0 0 1 1"/>')).toBe("svg-doctype");
    // Inside an element, between children: skipMisc runs there too.
    expect(rejectionCode('<svg viewBox="0 0 1 1"><g><!DoCtYpE svg></g></svg>')).toBe("svg-doctype");
  });

  it("rejects SMIL animation elements rather than skipping them", () => {
    const set =
      '<svg viewBox="0 0 10 10"><rect width="5" height="5"><set attributeName="href" to="javascript:alert(1)"/></rect></svg>';
    expect(rejectionCode(set)).toBe("svg-animation");

    const animate =
      '<svg viewBox="0 0 10 10"><rect width="5" height="5"><animate attributeName="fill" values="#ff0000;#00ff00"/></rect></svg>';
    expect(rejectionCode(animate)).toBe("svg-animation");

    expect(
      rejectionCode('<svg viewBox="0 0 10 10"><animateTransform attributeName="transform"/></svg>'),
    ).toBe("svg-animation");
    expect(rejectionCode('<svg viewBox="0 0 10 10"><animateMotion path="M 0 0"/></svg>')).toBe(
      "svg-animation",
    );
    // Mixed case and a namespace prefix are the same element to a browser.
    expect(rejectionCode('<svg viewBox="0 0 10 10"><ANIMATE attributeName="fill"/></svg>')).toBe(
      "svg-animation",
    );
    expect(rejectionCode('<svg viewBox="0 0 10 10"><svg:set attributeName="href"/></svg>')).toBe(
      "svg-animation",
    );
  });

  // A leading-only scheme check reads `0;javascript:…` as benign; every `;`-delimited segment has
  // to be inspected, and the segment count has to be accounted for rather than assumed.
  it("rejects a URL scheme in any segment of a values/to/from/by list", () => {
    const values =
      '<svg viewBox="0 0 10 10"><rect width="5" height="5" values="0; 1;javascript:alert(1)"/></svg>';
    expect(rejectionCode(values)).toBe("svg-unsafe-url");

    const to =
      '<svg viewBox="0 0 10 10"><rect width="5" height="5" to="0;vbscript:msgbox(1)"/></svg>';
    expect(rejectionCode(to)).toBe("svg-unsafe-url");

    const from =
      '<svg viewBox="0 0 10 10"><rect width="5" height="5" from="#a; data:text/html,alert(1)"/></svg>';
    expect(rejectionCode(from)).toBe("svg-unsafe-url");

    const by =
      '<svg viewBox="0 0 10 10"><rect width="5" height="5" by="0; &#106;avascript:alert(1)"/></svg>';
    expect(rejectionCode(by)).toBe("svg-unsafe-url");
  });

  it("still accepts ordinary multi-value lists", () => {
    expect(
      rejectionCode('<svg viewBox="0 0 10 10"><rect width="5" height="5" values="0;0.5;1"/></svg>'),
    ).toBe("none");
    expect(
      rejectionCode('<svg viewBox="0 0 10 10"><rect width="5" height="5" by="1;2"/></svg>'),
    ).toBe("none");
    // A raster data: URL in href is still inert and allowed; only animation lists refuse data:.
    expect(
      rejectionCode(
        '<svg viewBox="0 0 10 10"><image href="data:image/png;base64,iVBORw0KGgo="/></svg>',
      ),
    ).toBe("none");
  });

  it("returns warnings for safe-but-unsupported content instead of throwing", () => {
    const result = sanitizeSvg(
      '<svg viewBox="0 0 10 10"><text x="1" y="1">hi</text><rect width="5" height="5" fill="#ff0000"/></svg>',
    );
    expect(result.scene).not.toBeNull();
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.code).toBe("svg-unsupported");
    expect(result.scene?.shapes).toHaveLength(1);
  });

  it("refuses an SVG with no viewBox and no width/height", () => {
    const result = sanitizeSvg("<svg><rect width='5' height='5'/></svg>");
    expect(result.scene).toBeNull();
    expect(result.warnings.map((warning) => warning.code)).toEqual(["svg-unsupported"]);
  });

  it("rejects namespace-prefixed script and foreignObject tags", () => {
    expect(rejectionCode('<svg viewBox="0 0 10 10"><svg:script>alert(1)</svg:script></svg>')).toBe(
      "svg-script",
    );
    expect(
      rejectionCode('<svg viewBox="0 0 10 10"><svg:foreignObject width="1" height="1"/></svg>'),
    ).toBe("svg-foreign-object");
  });

  it("rejects a custom-prefixed xlink href", () => {
    const svg =
      '<svg viewBox="0 0 10 10" xmlns:xl="http://www.w3.org/1999/xlink"><image xl:href="https://example.com/a.png"/></svg>';
    expect(rejectionCode(svg)).toBe("svg-external-reference");
  });

  it("rejects prefixed event-handler attributes", () => {
    const svg = '<svg viewBox="0 0 10 10"><rect width="5" height="5" x:onload="steal()"/></svg>';
    expect(rejectionCode(svg)).toBe("svg-event-handler");
  });

  it("rejects url() with whitespace before the parenthesis", () => {
    const svg =
      '<svg viewBox="0 0 10 10"><rect width="5" height="5" fill="url (https://x/y.svg#p)"/></svg>';
    expect(rejectionCode(svg)).toBe("svg-external-reference");
  });

  it("rejects URL functions split by newline references and CSS escapes", () => {
    const newline =
      '<svg viewBox="0 0 10 10"><rect width="5" height="5" fill="url(&#x0a;https://x/y.svg#p)"/></svg>';
    expect(rejectionCode(newline)).toBe("svg-external-reference");

    const escaped =
      '<svg viewBox="0 0 10 10"><rect width="5" height="5" fill="u\\72 l(https://x/y.svg#p)"/></svg>';
    expect(rejectionCode(escaped)).toBe("svg-external-reference");
  });

  it("rejects style elements and xml-stylesheet processing instructions", () => {
    const style =
      '<svg viewBox="0 0 10 10"><style>@import url(https://x/y.css);</style><rect width="5" height="5"/></svg>';
    expect(rejectionCode(style)).toBe("svg-style");

    const cdata =
      '<svg viewBox="0 0 10 10"><style><![CDATA[rect{fill:url(https://x/y.svg#p)}]]></style></svg>';
    expect(rejectionCode(cdata)).toBe("svg-style");

    const pi =
      '<?xml-stylesheet href="https://x/y.css"?><svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>';
    expect(rejectionCode(pi)).toBe("svg-stylesheet");
  });

  it("rejects non-image data: URLs", () => {
    const xml = '<svg viewBox="0 0 10 10"><image href="data:text/xml,alert(1)"/></svg>';
    expect(rejectionCode(xml)).toBe("svg-unsafe-url");

    const spaced = '<svg viewBox="0 0 10 10"><image href="data: text/html,alert(1)"/></svg>';
    expect(rejectionCode(spaced)).toBe("svg-unsafe-url");

    const raster =
      '<svg viewBox="0 0 10 10"><image href="data:image/png;base64,iVBORw0KGgo="/></svg>';
    expect(rejectionCode(raster)).toBe("none");
  });

  it("rejects XML-illegal character references, including nested in defs/title/desc", () => {
    expect(rejectionCode('<svg viewBox="0 0 10 10" fill="&#x00;"/>')).toBe("svg-illegal-character");
    expect(rejectionCode('<svg viewBox="0 0 10 10"><defs><rect fill="&#x00;"/></defs></svg>')).toBe(
      "svg-illegal-character",
    );
    expect(
      rejectionCode('<svg viewBox="0 0 10 10"><title><tspan fill="&#x00;"/></title></svg>'),
    ).toBe("svg-illegal-character");
  });

  it("rejects an unterminated or quote-mismatched url()", () => {
    expect(rejectionCode('<svg viewBox="0 0 10 10" fill="url(https://evil.example/a.svg"/>')).toBe(
      "svg-external-reference",
    );
    expect(
      rejectionCode(`<svg viewBox="0 0 10 10" fill="url('https://evil.example/a.svg)"/>`),
    ).toBe("svg-external-reference");
    expect(
      rejectionCode(
        '<svg viewBox="0 0 10 10"><defs><rect fill="url(https://evil.example/a.svg"/></defs></svg>',
      ),
    ).toBe("svg-external-reference");
    // A benign local url(#a) earlier in the same value must not mask a trailing unterminated url(.
    expect(
      rejectionCode('<svg viewBox="0 0 10 10" fill="url(#a) url(https://evil.example/a.svg"/>'),
    ).toBe("svg-external-reference");
    expect(
      rejectionCode(
        '<svg viewBox="0 0 10 10"><defs><rect style="fill:url(#a);background:url(https://evil.example/a.svg"/></defs></svg>',
      ),
    ).toBe("svg-external-reference");
    // A CRLF pair consumed by a hex escape's trailing whitespace must not leave a stray url(.
    expect(
      rejectionCode(
        '<svg viewBox="0 0 10 10" fill="u\\72&#x0d;&#x0a;l(https://evil.example/a.svg)"/>',
      ),
    ).toBe("svg-external-reference");
  });

  it("treats a lone LF as a CSS line continuation, so u\\<LF>rl( cannot hide url(", () => {
    expect(
      rejectionCode('<svg viewBox="0 0 10 10" fill="u\\\nrl(https://evil.example/a.svg)"/>'),
    ).toBe("svg-external-reference");
    expect(
      rejectionCode('<svg viewBox="0 0 10 10" fill="u\\&#x0a;rl(https://evil.example/a.svg)"/>'),
    ).toBe("svg-external-reference");
    // CR is the third continuation character; it must collapse the same way LF does (GUARDS 22).
    expect(
      rejectionCode('<svg viewBox="0 0 10 10" fill="u\\&#x0d;rl(https://evil.example/a.svg)"/>'),
    ).toBe("svg-external-reference");
  });

  it("rejects raw XML-illegal bytes and &#x00; in character data", () => {
    expect(rejectionCode('<svg viewBox="0 0 10 10" fill="\u0000javascript:alert(1)"/>')).toBe(
      "svg-illegal-character",
    );
    expect(rejectionCode('<svg viewBox="0 0 10 10"><title>&#x00;</title></svg>')).toBe(
      "svg-illegal-character",
    );
    expect(rejectionCode('<svg viewBox="0 0 10 10">\u0000</svg>')).toBe("svg-illegal-character");
  });

  // A hostile attribute is one long run of `url(` openers or whitespace: the old matcher
  // re-scanned the value from every start position, so these took minutes instead of microseconds.
  // The budget is deliberately loose (a few hundred thousand times the linear cost) so only an
  // algorithmic regression — not a slow host — can fail it.
  it("scans an unterminated url( of 10k spaces in linear time", () => {
    // The trailing `x` matters: an attribute value is trimmed, and a value that ends in spaces
    // would collapse to a bare `url(` before the sanitiser ever sees it.
    const value = `url(${" ".repeat(10_000)}x`;
    const started = performance.now();
    expect(rejectionCode(`<svg viewBox="0 0 10 10" fill="${value}"/>`)).toBe(
      "svg-external-reference",
    );
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("scans thousands of nested url( openers in linear time", () => {
    const value = `${"url(".repeat(16_000)}#a`;
    const started = performance.now();
    expect(rejectionCode(`<svg viewBox="0 0 10 10" fill="${value}"/>`)).toBe(
      "svg-external-reference",
    );
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("scans thousands of quote-opened url( fragments in linear time", () => {
    const value = "url('".repeat(16_000);
    const started = performance.now();
    expect(rejectionCode(`<svg viewBox="0 0 10 10" fill="${value}"/>`)).toBe(
      "svg-external-reference",
    );
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("still accepts quoted local references and several url() functions in one value", () => {
    expect(rejectionCode('<svg viewBox="0 0 10 10" fill="url( #a )"/>')).toBe("none");
    expect(rejectionCode(`<svg viewBox="0 0 10 10" fill="url('#a') url(&quot;#b&quot;)"/>`)).toBe(
      "none",
    );
    expect(
      rejectionCode('<svg viewBox="0 0 10 10" fill="url(data:image/png;base64,iVBORw0KGgo=)"/>'),
    ).toBe("none");
  });

  // The old tokeniser re-sliced the remaining path data for every number, so a long-but-ordinary
  // path cost quadratic time and memory. A sticky regex reads the number in place.
  it("tokenises a 90k-token path in linear time", () => {
    const d = `M 0 0 ${"L 1 1 ".repeat(30_000)}`;
    const started = performance.now();
    const result = sanitizeSvg(`<svg viewBox="0 0 10 10"><path d="${d}"/></svg>`);
    expect(result.scene?.shapes[0]?.geometry.kind).toBe("path");
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

// ---------------------------------------------------------------------------------------------
// Paint path
// ---------------------------------------------------------------------------------------------

describe("SVG painting", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  const artwork = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">',
    '<rect x="10" y="10" width="30" height="20" fill="#ff0000"/>',
    '<circle cx="70" cy="30" r="10" fill="#00ff00"/>',
    '<path d="M 10 80 L 40 80 L 40 95 Z" fill="#0000ff"/>',
    "</svg>",
  ].join("");

  it("paints a whitelisted rect, circle and path as PDF vectors", async () => {
    const doc = imageDoc(svgAsset("logo"));
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
      images: { logo: svgBytes(artwork) },
    });
    const pdf = await PDFDocument.load(bytes);
    const content = contentStream(pdf);

    // Frame centre (100+100, 792−(200+100)) becomes a translate into a local, y-up frame.
    expect(content).toContain("1 0 0 1 200 492 cm");
    // ViewBox 100×100 into a 200×200 frame: scale 2, local origin (−100,−100).
    // rect (10,10,30,20) → local x −80, top 80, bottom 40, 60×40.
    // The painter emits a closed path (m/l/h/f) under a translate rather than the `re` shorthand;
    // both are the same filled rectangle, so assert the geometry the operator stream carries.
    expect(content).toContain("1 0 0 1 -80 40 cm");
    expect(content).toContain("0 40 l\n60 40 l\n60 0 l\nh\nf");
    expect(content).toContain("1 0 0 rg"); // red fill
    // path M 10 80 L 40 80 L 40 95 Z → PDF (−80,−60) (−20,−60) (−20,−10) with y negated.
    expect(content).toContain("-80 60 m");
    expect(content).toContain("-20 60 l");
    // No raster was embedded: the whole drawing is vector.
    // No raster was embedded: the drawing is vector, so no image XObject is reachable from the
    // page (an ExtGState entry in /XObject would be harmless, an /Image would not).
    const latin1 = new TextDecoder("latin1").decode(bytes);
    expect(latin1).not.toContain("/Subtype /Image");
  });

  it("reports an unsupported element as a warning and paints nothing for it", async () => {
    const warnings: PdfWarning[] = [];
    const doc = imageDoc(svgAsset("logo"));
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
      images: {
        logo: svgBytes('<svg viewBox="0 0 100 100"><text x="5" y="20">hello</text></svg>'),
      },
      onWarning: (warning) => warnings.push(warning),
    });

    expect(warnings.map((warning) => warning.code)).toEqual(["svg-unsupported"]);
    expect(warnings[0]?.assetId).toBe("logo");
    const content = contentStream(await PDFDocument.load(bytes));
    expect(content).not.toContain("re");
    expect(content).not.toContain("BT");
  });

  it("skips a curved path with a warning but keeps the rest of the drawing", async () => {
    const warnings: PdfWarning[] = [];
    const doc = imageDoc(svgAsset("logo"));
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
      images: {
        logo: svgBytes(
          [
            '<svg viewBox="0 0 100 100">',
            '<path d="M 0 0 C 20 20 40 20 60 0" fill="#ff0000"/>',
            '<rect x="10" y="10" width="10" height="10" fill="#00ff00"/>',
            "</svg>",
          ].join(""),
        ),
      },
      onWarning: (warning) => warnings.push(warning),
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("svg-unsupported");
    const content = contentStream(await PDFDocument.load(bytes));
    expect(content).toContain("1 0 0 1 -80 60 cm");
    expect(content).toContain("0 20 l\n20 20 l\n20 0 l\nh\nf");
    expect(content).not.toContain(" c\n");
  });

  it("refuses a dangerous SVG with a warning and paints nothing, without throwing", async () => {
    const warnings: PdfWarning[] = [];
    const doc = imageDoc(svgAsset("logo"));
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
      images: { logo: svgBytes('<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>') },
      onWarning: (warning) => warnings.push(warning),
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("svg-rejected");
    expect(warnings[0]?.message).toContain("svg-script");
    const content = contentStream(await PDFDocument.load(bytes));
    expect(content).not.toContain("re");
    expect(content).not.toContain(" m");
  });

  it("produces byte-identical PDFs for the same SVG", async () => {
    const doc = imageDoc(svgAsset("logo"));
    const layout = layoutDocument(doc, registry);
    const first = await exportToPdf(doc, layout, { images: { logo: svgBytes(artwork) } });
    const second = await exportToPdf(doc, layout, { images: { logo: svgBytes(artwork) } });
    expect(sha256(first)).toBe(sha256(second));

    const recoloured = artwork.replace("#ff0000", "#000000");
    const changed = await exportToPdf(doc, layout, { images: { logo: svgBytes(recoloured) } });
    expect(sha256(changed)).not.toBe(sha256(first));
  });

  it("keeps the closing edge of a Z-terminated stroked path", async () => {
    const doc = imageDoc(svgAsset("logo"));
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
      images: {
        logo: svgBytes(
          '<svg viewBox="0 0 100 100"><path d="M 10 80 L 40 80 L 40 95 Z" fill="none" stroke="#000000" stroke-width="2"/></svg>',
        ),
      },
    });
    const content = contentStream(await PDFDocument.load(bytes));
    // The triangle must close back to its first point before it is stroked.
    expect(content).toContain("-20 90 l\nh\nS");
  });

  it("clips preserveAspectRatio=slice to the target box in a stretch frame", async () => {
    const doc = imageDoc(svgAsset("logo"), { width: 200, height: 100, fit: "stretch" });
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
      images: {
        logo: svgBytes(
          '<svg viewBox="0 0 100 100" preserveAspectRatio="xMidYMid slice"><rect width="100" height="100" fill="#ff0000"/></svg>',
        ),
      },
    });
    const content = contentStream(await PDFDocument.load(bytes));
    // A 1:1 scene in a 2:1 frame scales to 200×200 under `slice`; the overflow is clipped away.
    // The placed box is 200×100, centred on the frame: local clip rectangle (-100,-50,200,100).
    expect(content).toContain("-100 -50 200 100 re\nW\nn");
  });

  it("inherits root <svg> paint and warns about a root style attribute", async () => {
    const inherited = imageDoc(svgAsset("logo"));
    const inheritedBytes = await exportToPdf(inherited, layoutDocument(inherited, registry), {
      images: {
        logo: svgBytes(
          '<svg viewBox="0 0 100 100" fill="#00ff00"><rect width="50" height="50"/></svg>',
        ),
      },
    });
    expect(contentStream(await PDFDocument.load(inheritedBytes))).toContain("0 1 0 rg");

    // A root style/transform/filter is refused instead of silently dropped.
    const blocked = sanitizeSvg(
      '<svg viewBox="0 0 100 100" style="fill:red"><rect width="50" height="50"/></svg>',
    );
    expect(blocked.scene).toBeNull();
    expect(blocked.warnings.map((warning) => warning.code)).toEqual(["svg-unsupported"]);
    expect(blocked.warnings[0]?.message).toContain("style");
  });

  it("honours fit=cover by clipping the overflowing viewBox", async () => {
    const doc = imageDoc(svgAsset("logo"), {
      width: 200,
      height: 100,
      fit: "cover",
      x: 50,
      y: 50,
    });
    const bytes = await exportToPdf(doc, layoutDocument(doc, registry), {
      images: { logo: svgBytes(artwork) },
    });
    // 1:1 artwork in a 2:1 frame scales to 200×200; the overflow is clipped with W n.
    expect(contentStream(await PDFDocument.load(bytes))).toMatch(/\bW\s*n\b/);
  });
});
