/**
 * Fixtures for the `.docx` importer (#489) and the Markdown importer.
 *
 * A `.docx` is a ZIP with `word/document.xml` at its centre. Building the archive in code keeps the
 * fixture readable in review (the XML is right there, not opaque bytes) while still exercising the
 * real ZIP reader in `opub.ts`; the WordprocessingML below is a trimmed but valid main document.
 */
import { zipSync, strToU8 } from "fflate";

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

function wrapDocument(body: string): string {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="${W_NS}"><w:body>${body}<w:sectPr/></w:body></w:document>`
  );
}

/** One paragraph: `props` goes inside `w:pPr`, `runs` is raw `w:r` markup. */
function paragraph(runs: string, props = ""): string {
  return `<w:p>${props === "" ? "" : `<w:pPr>${props}</w:pPr>`}${runs}</w:p>`;
}

function run(text: string, props = ""): string {
  return `<w:r>${props === "" ? "" : `<w:rPr>${props}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r>`;
}

function numbering(numId: number, abstractNumId: number, numFmt: "bullet" | "decimal"): string {
  return (
    `<w:numbering xmlns:w="${W_NS}">` +
    `<w:abstractNum w:abstractNumId="${abstractNumId}"><w:lvl w:ilvl="0"><w:numFmt w:val="${numFmt}"/></w:lvl></w:abstractNum>` +
    `<w:num w:numId="${numId}"><w:abstractNumId w:val="${abstractNumId}"/></w:num>` +
    `</w:numbering>`
  );
}

/** Packs parts into a deterministic `.docx` (ZIP) archive. */
export function buildDocx(parts: Record<string, string>): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(parts)) files[name] = strToU8(content);
  return zipSync(files, { level: 6 });
}

/** A newsletter-ish article: headings, bold/italic/underline, a bullet list and a numbered list. */
export function articleDocx(): Uint8Array {
  const body =
    paragraph(run("Spring Field Notes"), `<w:pStyle w:val="Heading1"/>`) +
    paragraph(
      [
        run("The meadow "),
        run("opened early", "<w:b/>"),
        run(" this year, and the "),
        run("cranes", "<w:i/>"),
        run(" returned "),
        run("before the thaw", '<w:u w:val="single"/>'),
        run("."),
      ].join(""),
    ) +
    paragraph(run("Sightings"), `<w:pStyle w:val="Heading2"/>`) +
    paragraph(run("First light"), `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>`) +
    paragraph(run("Second pass"), `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>`) +
    paragraph(
      run("Count the nests"),
      `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>`,
    ) +
    paragraph("") +
    paragraph(run("Filed by the field desk."));

  return buildDocx({
    "[Content_Types].xml": `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
    "word/document.xml": wrapDocument(body),
    "word/numbering.xml": numbering(1, 10, "bullet") + numbering(2, 20, "decimal"),
  });
}

/** The Markdown fixture, kept as a string so the expected parse is reviewable beside it. */
export const ARTICLE_MARKDOWN = `# Spring Field Notes

The meadow **opened early** this year, and the *cranes* returned
before the thaw.

## Sightings

- First light
- Second pass

1. Count the nests
2. File the report
`;
