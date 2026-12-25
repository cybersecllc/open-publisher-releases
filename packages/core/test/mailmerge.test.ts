import { describe, expect, it } from "vitest";
import {
  bindFields,
  CsvError,
  deserializeOpub,
  expandDocument,
  listMergeFields,
  parseCsv,
  parseDocument,
  serializeOpub,
  sha256Hex,
  validateDocument,
  type CsvTable,
  type DocumentInput,
} from "@opub/core";

/** Asserts that `parseCsv` throws and returns the typed error for inspection. */
function catchCsvError(run: () => unknown): CsvError {
  try {
    run();
  } catch (error) {
    if (error instanceof CsvError) return error;
    throw error;
  }
  throw new Error("expected parseCsv to throw a CsvError");
}

const STAMP_BYTES = new Uint8Array([1, 2, 3]);

/**
 * A realistic 6×4 in postcard: greeting headline, a grouped address block, a stamp image on a
 * page guide, and a master page that prints the postcode in the footer. Every construct an
 * expansion has to walk — group children, frame references, master pages, assets, guides — is
 * present, so the fixture fails loudly if the id rewrite ever misses a branch.
 */
const postcard: DocumentInput = {
  schemaVersion: 1,
  id: "fx-postcard",
  title: "Holiday Postcard",
  displayUnit: "in",
  pageSetup: {
    widthPt: 432,
    heightPt: 288,
    facingPages: false,
    margins: { top: 18, bottom: 18, inside: 18, outside: 18 },
    bleedPt: 9,
    columns: { count: 1, gutterPt: 12 },
  },
  styles: {
    paragraph: { body: { id: "body", name: "Body", lineHeight: 1.2 } },
    character: {},
  },
  stories: {
    "s-headline": {
      id: "s-headline",
      paragraphs: [
        {
          id: "h-1",
          styleId: "body",
          runs: [{ text: "Hello " }, { text: "{{FirstName}}", fontWeight: 700 }],
        },
      ],
    },
    "s-address": {
      id: "s-address",
      paragraphs: [
        { id: "a-1", styleId: "body", runs: [{ text: "{{FirstName}} {{LastName}}" }] },
        { id: "a-2", styleId: "body", runs: [{ text: "{{Address}}" }] },
        { id: "a-3", styleId: "body", runs: [{ text: "{{City}}, {{State}} {{Zip}}" }] },
      ],
    },
    "s-legal": {
      id: "s-legal",
      paragraphs: [{ id: "l-1", runs: [{ text: "ZIP {{Zip}}" }] }],
    },
  },
  masterPages: {
    "m-postcard": {
      id: "m-postcard",
      name: "Postcard footer",
      objects: [
        {
          id: "footer",
          type: "text",
          x: 216,
          y: 264,
          width: 198,
          height: 18,
          storyId: "s-legal",
        },
      ],
    },
  },
  pages: [
    {
      id: "pg-front",
      masterPageId: "m-postcard",
      guides: [{ id: "g-1", axis: "x", positionPt: 216 }],
      objects: [
        {
          id: "headline",
          type: "text",
          x: 18,
          y: 18,
          width: 240,
          height: 36,
          storyId: "s-headline",
        },
        {
          id: "addr-group",
          type: "group",
          x: 216,
          y: 120,
          width: 192,
          height: 96,
          children: [
            {
              id: "addr",
              type: "text",
              x: 0,
              y: 0,
              width: 192,
              height: 96,
              storyId: "s-address",
            },
          ],
        },
        {
          id: "stamp",
          type: "image",
          x: 384,
          y: 18,
          width: 30,
          height: 36,
          assetId: "asset-stamp",
        },
      ],
    },
  ],
  assets: {
    "asset-stamp": {
      id: "asset-stamp",
      filename: "stamp.png",
      mimeType: "image/png",
      widthPx: 120,
      heightPx: 144,
      sha256: sha256Hex(STAMP_BYTES),
    },
  },
};

/**
 * Five address records, CRLF line endings and a BOM, with the three CSV quoting cases a real
 * export produces: a comma in the address, escaped quotes in a household name, and a
 * multi-line address.
 */
const fiveRecordCsv =
  "\uFEFFFirstName,LastName,Address,City,State,Zip\r\n" +
  'Ada,Lovelace,"12 Analytical Way, Suite 4",London,LDN,N1\r\n' +
  'Grace,Hopper,"The ""Compiler"" House",Arlington,VA,22201\r\n' +
  'Katherine,Johnson,"5 Orbit Road\nApt 9",Hampton,VA,23666\r\n' +
  "Margaret,Hamilton,1 Apollo Lane,Cambridge,MA,02138\r\n" +
  "Dorothy,Vaughan,7 West Area Road,Hampton,VA,23666\r\n";

function paragraphTexts(doc: ReturnType<typeof parseDocument>, storyId: string): string[] {
  return doc.stories[storyId]!.paragraphs.map((paragraph) =>
    paragraph.runs.map((run) => run.text).join(""),
  );
}

describe("parseCsv", () => {
  it("parses CRLF and LF rows into header-keyed records", () => {
    const table = parseCsv("Name,City\r\nAda,London\nGrace,Arlington\r\n");

    expect(table.headers).toEqual(["Name", "City"]);
    expect(table.rows).toEqual([
      { Name: "Ada", City: "London" },
      { Name: "Grace", City: "Arlington" },
    ]);
  });

  it("strips a UTF-8 BOM before the first header", () => {
    const table = parseCsv("\uFEFFName,City\nAda,London");

    expect(table.headers).toEqual(["Name", "City"]);
    expect(table.rows[0]).toEqual({ Name: "Ada", City: "London" });
  });

  it("handles quoted commas, escaped quotes and embedded newlines", () => {
    const table = parseCsv(
      'Name,Note\r\n"Lovelace, Ada","She said ""hello"""\r\nHopper,"line one\r\nline two"\r\n',
    );

    expect(table.rows).toEqual([
      { Name: "Lovelace, Ada", Note: 'She said "hello"' },
      { Name: "Hopper", Note: "line one\nline two" },
    ]);
  });

  it("keeps a quoted field containing a newline as a single record", () => {
    const table = parseCsv('Name,Address\n"Ada","1 Way\nApt 2"\n"Grace","2 Way"\n');

    expect(table.rows).toHaveLength(2);
    expect(table.rows[0]?.Address).toBe("1 Way\nApt 2");
    expect(table.rows[1]?.Address).toBe("2 Way");
  });

  it("normalises CRLF inside a quoted cell to a single LF", () => {
    const table = parseCsv('Name,Address\r\n"Ada","1 Way\r\nApt 2"\r\n');

    expect(table.rows[0]?.Address).toBe("1 Way\nApt 2");
    expect(table.rows[0]?.Address).not.toContain("\r");
  });

  it("normalises a lone CR inside a quoted cell to a single LF", () => {
    const table = parseCsv('Name,Address\r\n"Ada","1 Way\rApt 2"\r\n');

    expect(table.rows[0]?.Address).toBe("1 Way\nApt 2");
    expect(table.rows[0]?.Address).not.toContain("\r");
  });

  it("trims header names and accepts a final row without a newline", () => {
    const table = parseCsv(" First , Last \nAda,Lovelace");

    expect(table.headers).toEqual(["First", "Last"]);
    expect(table.rows).toEqual([{ First: "Ada", Last: "Lovelace" }]);
  });

  it("does not rejoin a CRLF record separator into the previous quoted cell", () => {
    const table = parseCsv('Name,Note\r\nAda,"a\r\r\nb"\r\nGrace,"c"\r\n');

    expect(table.rows).toEqual([
      { Name: "Ada", Note: "a\n\nb" },
      { Name: "Grace", Note: "c" },
    ]);
  });

  it("rejects an empty header row", () => {
    const error = catchCsvError(() => parseCsv(""));

    expect(error.code).toBe("empty-header");
    expect(error.row).toBe(1);
    expect(error.message).toContain("header row is empty");
  });

  it("rejects a ragged row with a typed error naming the row", () => {
    const error = catchCsvError(() => parseCsv("Name,City\nAda,London\nGrace"));

    expect(error).toBeInstanceOf(CsvError);
    expect(error.code).toBe("ragged-row");
    expect(error.row).toBe(3);
    expect(error.message).toContain("row 3");
    expect(error.message).toContain("2 columns");
  });

  it("rejects duplicate header names", () => {
    const error = catchCsvError(() => parseCsv("Name,Name\nAda,Lovelace"));

    expect(error.code).toBe("duplicate-header");
    expect(error.message).toContain('"Name"');
  });

  it("rejects an unterminated quoted field and names the row", () => {
    const error = catchCsvError(() => parseCsv('Name\n"Ada\n'));

    expect(error.code).toBe("unterminated-quote");
    expect(error.row).toBe(2);
    expect(error.message).toContain("row 2");
  });
});

describe("bindFields", () => {
  it("resolves {{Field}} tokens against one record", () => {
    const bound = bindFields("Hello {{FirstName}} {{LastName}}!", {
      FirstName: "Ada",
      LastName: "Lovelace",
    });

    expect(bound.text).toBe("Hello Ada Lovelace!");
    expect(bound.warnings).toEqual([]);
  });

  it("warns about an unknown field and leaves the token as written", () => {
    const bound = bindFields("Hi {{Nickname}}, {{FirstName}}", { FirstName: "Ada" });

    expect(bound.text).toBe("Hi {{Nickname}}, Ada");
    expect(bound.warnings).toEqual([
      {
        code: "unknown-field",
        field: "Nickname",
        message: 'unknown merge field "{{Nickname}}"; the token is left as written',
      },
    ]);
  });

  it("does not resolve a field through Object.prototype", () => {
    const bound = bindFields("{{constructor}} {{toString}}", {});

    expect(bound.text).toBe("{{constructor}} {{toString}}");
    expect(bound.warnings.map((warning) => warning.field)).toEqual(["constructor", "toString"]);
  });

  it("resolves a parsed CSV header named constructor as an own property", () => {
    const table = parseCsv("constructor\nsafe");
    const bound = bindFields("{{constructor}}", table.rows[0]!);

    expect(bound.text).toBe("safe");
    expect(bound.warnings).toEqual([]);
  });

  it("trims whitespace inside a token", () => {
    expect(bindFields("{{ FirstName }}", { FirstName: "Ada" }).text).toBe("Ada");
  });

  it("renders {{{{ as a literal {{ escape", () => {
    const bound = bindFields("{{{{FirstName}} is a token, not {{FirstName}}", {
      FirstName: "Ada",
    });

    expect(bound.text).toBe("{{FirstName}} is a token, not Ada");
    expect(bound.warnings).toEqual([]);
  });

  it("leaves {{pageNumber}} and {{pageCount}} untouched, even when the record has them", () => {
    const bound = bindFields("Page {{pageNumber}} of {{pageCount}}", {
      pageNumber: "999",
      pageCount: "999",
    });

    expect(bound.text).toBe("Page {{pageNumber}} of {{pageCount}}");
    expect(bound.warnings).toEqual([]);
  });

  it("leaves a reserved layout token in a record that does not define it", () => {
    const bound = bindFields("{{pageNumber}}", {});

    expect(bound.text).toBe("{{pageNumber}}");
    expect(bound.warnings).toEqual([]);
  });

  it("warns once about an unterminated {{", () => {
    const bound = bindFields("Hi {{FirstName", { FirstName: "Ada" });

    expect(bound.text).toBe("Hi {{FirstName");
    expect(bound.warnings).toHaveLength(1);
    expect(bound.warnings[0]?.code).toBe("unterminated-token");
  });
});

describe("listMergeFields", () => {
  it("lists every field in first-appearance order with its locations", () => {
    const manifest = listMergeFields(parseDocument(postcard));

    expect(manifest.names).toEqual(["FirstName", "LastName", "Address", "City", "State", "Zip"]);
    expect(manifest.fields[0]).toEqual({
      name: "FirstName",
      occurrences: 2,
      storyIds: ["s-headline", "s-address"],
      paragraphIds: ["h-1", "a-1"],
    });
    expect(manifest.fields.at(-1)).toEqual({
      name: "Zip",
      occurrences: 2,
      storyIds: ["s-address", "s-legal"],
      paragraphIds: ["a-3", "l-1"],
    });
  });

  it("does not report an escaped {{{{ as a field, and still finds a token after it", () => {
    const doc = parseDocument(postcard);
    doc.stories["s-headline"]!.paragraphs[0]!.runs = [
      { text: "Use {{{{Field}} literally and {{Real}}" },
    ];

    const manifest = listMergeFields(doc);
    expect(manifest.names).not.toContain("Field");
    expect(manifest.names[0]).toBe("Real");
  });

  it("omits the reserved layout tokens the paginator owns", () => {
    const doc = parseDocument(postcard);
    doc.stories["s-legal"]!.paragraphs[0]!.runs = [
      { text: "Page {{pageNumber}} of {{pageCount}} — {{Zip}}" },
    ];

    const manifest = listMergeFields(doc);

    expect(manifest.names).not.toContain("pageNumber");
    expect(manifest.names).not.toContain("pageCount");
    expect(manifest.names).toEqual(["FirstName", "LastName", "Address", "City", "State", "Zip"]);
  });
});

describe("expandDocument", () => {
  const table = parseCsv(fiveRecordCsv);

  it("expands one document per record and binds every story", () => {
    const { documents, warnings } = expandDocument(parseDocument(postcard), table);

    expect(documents).toHaveLength(5);
    expect(warnings).toEqual([]);
    expect(paragraphTexts(documents[0]!, "s-headline-r1")).toEqual(["Hello Ada"]);
    expect(paragraphTexts(documents[0]!, "s-address-r1")).toEqual([
      "Ada Lovelace",
      "12 Analytical Way, Suite 4",
      "London, LDN N1",
    ]);
    expect(paragraphTexts(documents[1]!, "s-address-r2")).toEqual([
      "Grace Hopper",
      'The "Compiler" House',
      "Arlington, VA 22201",
    ]);
    expect(paragraphTexts(documents[2]!, "s-address-r3")[1]).toBe("5 Orbit Road\nApt 9");
    expect(paragraphTexts(documents[4]!, "s-legal-r5")).toEqual(["ZIP 23666"]);
  });

  it("suffixes every id and rewrites story, frame, guide and master-page references", () => {
    const { documents } = expandDocument(parseDocument(postcard), table);
    const first = documents[0]!;

    expect(first.id).toBe("fx-postcard-r1");
    expect(first.pages[0]?.id).toBe("pg-front-r1");
    expect(first.pages[0]?.masterPageId).toBe("m-postcard-r1");
    expect(first.pages[0]?.guides[0]?.id).toBe("g-1-r1");
    expect(Object.keys(first.stories)).toEqual(["s-headline-r1", "s-address-r1", "s-legal-r1"]);
    expect(first.stories["s-address-r1"]?.paragraphs[1]?.id).toBe("a-2-r1");
    expect(Object.keys(first.masterPages)).toEqual(["m-postcard-r1"]);

    const [headline, group, stamp] = first.pages[0]!.objects;
    expect(headline?.id).toBe("headline-r1");
    expect(headline?.type === "text" && headline.storyId).toBe("s-headline-r1");
    expect(group?.type === "group" && group.children[0]?.id).toBe("addr-r1");
    expect(
      group?.type === "group" && group.children[0]?.type === "text" && group.children[0].storyId,
    ).toBe("s-address-r1");
    expect(stamp?.type === "image" && stamp.assetId).toBe("asset-stamp");
    expect(
      first.masterPages["m-postcard-r1"]?.objects[0]?.type === "text" &&
        first.masterPages["m-postcard-r1"]?.objects[0]?.storyId,
    ).toBe("s-legal-r1");
  });

  it("leaves asset ids, geometry and the asset map untouched", () => {
    const doc = parseDocument(postcard);
    const { documents } = expandDocument(doc, parseCsv("FirstName\nAda\n"));
    const first = documents[0]!;
    const stamp = first.pages[0]?.objects[2];

    expect(stamp?.type === "image" && stamp.assetId).toBe("asset-stamp");
    expect(stamp?.x).toBe(384);
    expect(stamp?.width).toBe(30);
    expect(first.assets).toEqual(doc.assets);
    expect(first.pageSetup).toEqual(doc.pageSetup);
    expect(first.mailMerge).toBeUndefined();
  });

  it("never mutates the input document", () => {
    const doc = parseDocument(postcard);
    doc.mailMerge = { headers: ["FirstName"], rows: [], activePreviewRowIndex: null };
    const before = JSON.stringify(doc);

    const { documents } = expandDocument(doc, table);

    expect(JSON.stringify(doc)).toBe(before);
    expect(documents[0]).not.toBe(doc);
    expect(documents[0]?.stories["s-address-r1"]).not.toBe(doc.stories["s-address"]);
  });

  it("keeps both records when a suffixed id collides with an existing id", () => {
    const doc = parseDocument(postcard);
    doc.stories["s-headline-r1"] = {
      id: "s-headline-r1",
      paragraphs: [{ id: "h-1-r1", styleId: "body", runs: [{ text: "Preexisting headline" }] }],
    };
    doc.masterPages["m-postcard-r1"] = {
      id: "m-postcard-r1",
      name: "Preexisting footer",
      objects: [
        {
          id: "footer-r1",
          type: "text",
          x: 216,
          y: 264,
          width: 198,
          height: 18,
          rotationDeg: 0,
          opacity: 1,
          locked: false,
          visible: true,
          wrap: { mode: "none", marginPt: 6 },
          shadow: null,
          storyId: "s-headline-r1",
          paddingPt: { top: 0, right: 0, bottom: 0, left: 0 },
          columns: 1,
          columnGutterPt: 12,
          verticalAlign: "top",
          strokeWidthPt: 0,
        },
      ],
    };

    const { documents } = expandDocument(
      doc,
      parseCsv("FirstName,LastName,Address,City,State,Zip\nAda,Lovelace,1 Way,London,LDN,N1\n"),
    );
    const first = documents[0]!;

    expect(Object.keys(first.stories)).toEqual([
      "s-headline-r1",
      "s-address-r1",
      "s-legal-r1",
      "s-headline-r1-r1",
    ]);
    expect(paragraphTexts(first, "s-headline-r1")).toEqual(["Hello Ada"]);
    expect(paragraphTexts(first, "s-headline-r1-r1")).toEqual(["Preexisting headline"]);

    expect(Object.keys(first.masterPages)).toEqual(["m-postcard-r1", "m-postcard-r1-r1"]);
    const footer = first.masterPages["m-postcard-r1"]?.objects[0];
    const preexistingFooter = first.masterPages["m-postcard-r1-r1"]?.objects[0];
    expect(footer?.type === "text" && footer.storyId).toBe("s-legal-r1");
    expect(preexistingFooter?.type === "text" && preexistingFooter.storyId).toBe(
      "s-headline-r1-r1",
    );
    expect(validateDocument(first)).toEqual([]);
  });

  it("produces byte-identical documents when expanded twice", () => {
    const now = () => new Date("2026-12-21T00:00:00.000Z");
    const doc = parseDocument(postcard);
    const first = expandDocument(doc, table);
    const second = expandDocument(doc, table);
    const assets = { "asset-stamp": STAMP_BYTES };

    expect(JSON.stringify(first.documents)).toBe(JSON.stringify(second.documents));
    for (let index = 0; index < first.documents.length; index += 1) {
      const left = serializeOpub({ document: first.documents[index]!, assets, now });
      const right = serializeOpub({ document: second.documents[index]!, assets, now });
      expect(Array.from(left)).toEqual(Array.from(right));
    }
  });

  it("expands five postcard records into standalone, loadable documents", () => {
    const { documents } = expandDocument(parseDocument(postcard), table);

    for (const document of documents) {
      expect(validateDocument(document)).toEqual([]);
      const bytes = serializeOpub({ document, assets: { "asset-stamp": STAMP_BYTES } });
      expect(deserializeOpub(bytes).document).toEqual(document);
    }
  });

  it("binds a token that straddles two runs, keeping both runs' formatting", () => {
    const doc = parseDocument(postcard);
    doc.stories["s-headline"]!.paragraphs[0]!.runs = [
      { text: "Hi {{", fontWeight: 400 },
      { text: "FirstName}}!", fontWeight: 700 },
    ];

    const { documents } = expandDocument(doc, parseCsv("FirstName\nAda\n"));
    const runs = documents[0]!.stories["s-headline-r1"]!.paragraphs[0]!.runs;

    expect(runs.map((run) => run.text)).toEqual(["Hi Ada", "!"]);
    expect(runs[1]?.fontWeight).toBe(700);
  });

  it("reports unknown fields with the record and paragraph that asked for them", () => {
    const sparse: CsvTable = { headers: ["City"], rows: [{ City: "London" }] };

    const { documents, warnings } = expandDocument(parseDocument(postcard), sparse);

    expect(warnings).toContainEqual({
      code: "unknown-field",
      field: "FirstName",
      message: 'unknown merge field "{{FirstName}}"; the token is left as written',
      recordIndex: 0,
      storyId: "s-headline",
      paragraphId: "h-1",
    });
    expect(documents[0]!.stories["s-address-r1"]!.paragraphs[0]!.runs[0]?.text).toBe(
      "{{FirstName}} {{LastName}}",
    );
  });

  it("keeps {{pageNumber}} in a master-page footer and ignores a CSV column of that name", () => {
    const doc = parseDocument(postcard);
    doc.stories["s-headline"]!.paragraphs[0]!.runs = [
      { text: "Page {{pageNumber}} of {{pageCount}}" },
    ];
    doc.stories["s-address"]!.paragraphs = [
      { id: "a-1", styleId: "body", runs: [{ text: "Hello" }] },
    ];
    doc.stories["s-legal"]!.paragraphs[0]!.runs = [
      { text: "Page {{pageNumber}} of {{pageCount}}" },
    ];

    const { documents, warnings } = expandDocument(
      doc,
      parseCsv("pageNumber,pageCount\n999,999\n"),
    );

    expect(warnings).toEqual([]);
    expect(paragraphTexts(documents[0]!, "s-headline-r1")).toEqual([
      "Page {{pageNumber}} of {{pageCount}}",
    ]);
    expect(paragraphTexts(documents[0]!, "s-legal-r1")).toEqual([
      "Page {{pageNumber}} of {{pageCount}}",
    ]);
  });
});

describe("expandDocument — blank-field paragraph suppression", () => {
  /** A postcard whose address block ends with optional lines the CSV may leave empty. */
  function optionalAddressDocument(): ReturnType<typeof parseDocument> {
    const doc = parseDocument(postcard);
    doc.stories["s-address"]!.paragraphs = [
      { id: "a-1", styleId: "body", runs: [{ text: "{{FirstName}} {{LastName}}" }] },
      { id: "a-2", styleId: "body", runs: [{ text: "{{Address}}" }] },
      { id: "a-3", styleId: "body", runs: [{ text: "{{Address2}}" }] },
      { id: "a-4", styleId: "body", runs: [{ text: "{{City}}, {{State}} {{Zip}}" }] },
    ];
    return doc;
  }

  it("drops the optional line when its only field is empty for that record", () => {
    const table = parseCsv(
      "FirstName,LastName,Address,Address2,City,State,Zip\n" +
        "Ada,Lovelace,12 Analytical Way,,London,LDN,N1\n" +
        "Grace,Hopper,1 Compiler House,Suite 9,Arlington,VA,22201\n",
    );

    const { documents, warnings } = expandDocument(optionalAddressDocument(), table);

    expect(warnings).toEqual([]);
    expect(paragraphTexts(documents[0]!, "s-address-r1")).toEqual([
      "Ada Lovelace",
      "12 Analytical Way",
      "London, LDN N1",
    ]);
    expect(paragraphTexts(documents[1]!, "s-address-r2")).toEqual([
      "Grace Hopper",
      "1 Compiler House",
      "Suite 9",
      "Arlington, VA 22201",
    ]);
  });

  it("drops a paragraph whose fields are all empty, separators and all", () => {
    const table = parseCsv(
      "FirstName,LastName,Address,Address2,City,State,Zip\n" +
        "Ada,Lovelace,12 Analytical Way,,,,\n",
    );

    const { documents } = expandDocument(optionalAddressDocument(), table);

    expect(paragraphTexts(documents[0]!, "s-address-r1")).toEqual([
      "Ada Lovelace",
      "12 Analytical Way",
    ]);
  });

  it("keeps the paragraph when any field on the line has content", () => {
    const table = parseCsv(
      "FirstName,LastName,Address,Address2,City,State,Zip\n" +
        "Ada,Lovelace,12 Analytical Way,,London,,\n",
    );

    const { documents } = expandDocument(optionalAddressDocument(), table);

    expect(paragraphTexts(documents[0]!, "s-address-r1")).toEqual([
      "Ada Lovelace",
      "12 Analytical Way",
      "London,  ",
    ]);
  });

  it("keeps a paragraph whose literal text carries an authored label", () => {
    const doc = optionalAddressDocument();
    doc.stories["s-address"]!.paragraphs[2] = {
      id: "a-3",
      styleId: "body",
      runs: [{ text: "Apt: {{Address2}}" }],
    };

    const { documents } = expandDocument(
      doc,
      parseCsv("FirstName,LastName,Address,Address2,City,State,Zip\nAda,L,,,London,,\n"),
    );

    expect(paragraphTexts(documents[0]!, "s-address-r1")).toContain("Apt: ");
  });

  it("keeps a separator-only paragraph that has no merge field at all", () => {
    const doc = optionalAddressDocument();
    doc.stories["s-address"]!.paragraphs.push({
      id: "a-5",
      styleId: "body",
      runs: [{ text: "— —" }],
    });

    const { documents } = expandDocument(
      doc,
      parseCsv("FirstName,LastName,Address,Address2,City,State,Zip\nAda,L,,,London,,\n"),
    );

    expect(paragraphTexts(documents[0]!, "s-address-r1")).toContain("— —");
  });

  it("keeps a paragraph that carries a reserved layout token", () => {
    const doc = optionalAddressDocument();
    doc.stories["s-address"]!.paragraphs[3] = {
      id: "a-4",
      styleId: "body",
      runs: [{ text: "{{City}} {{pageNumber}}" }],
    };

    const { documents, warnings } = expandDocument(
      doc,
      parseCsv("FirstName,LastName,Address,Address2,City,State,Zip\nAda,L,,,London,,\n"),
    );

    expect(warnings).toEqual([]);
    expect(paragraphTexts(documents[0]!, "s-address-r1")).toContain("London {{pageNumber}}");
  });

  it("keeps a paragraph with an unknown field and still warns", () => {
    const doc = optionalAddressDocument();
    doc.stories["s-address"]!.paragraphs[2] = {
      id: "a-3",
      styleId: "body",
      runs: [{ text: "{{Nickname}}" }],
    };

    const { documents, warnings } = expandDocument(
      doc,
      parseCsv("FirstName,LastName,Address,Address2,City,State,Zip\nAda,L,,,London,,\n"),
    );

    expect(warnings).toContainEqual(
      expect.objectContaining({ code: "unknown-field", field: "Nickname", recordIndex: 0 }),
    );
    expect(paragraphTexts(documents[0]!, "s-address-r1")).toContain("{{Nickname}}");
  });

  it("keeps every paragraph when suppression is switched off", () => {
    const { documents } = expandDocument(
      optionalAddressDocument(),
      parseCsv("FirstName,LastName,Address,Address2,City,State,Zip\nAda,L,,,London,,\n"),
      { suppressBlankParagraphs: false },
    );

    expect(paragraphTexts(documents[0]!, "s-address-r1")).toEqual(["Ada L", "", "", "London,  "]);
  });

  it("drops a paragraph that straddles runs only when the whole line is empty", () => {
    const doc = optionalAddressDocument();
    doc.stories["s-address"]!.paragraphs[2] = {
      id: "a-3",
      styleId: "body",
      runs: [{ text: "Apt {{" }, { text: "Address2}}", fontWeight: 700 }],
    };

    const { documents } = expandDocument(
      doc,
      parseCsv("FirstName,LastName,Address,Address2,City,State,Zip\nAda,L,,,London,,\n"),
    );

    // "Apt " is authored text, not a separator, so the empty line survives as "Apt ".
    expect(paragraphTexts(documents[0]!, "s-address-r1")).toContain("Apt ");
  });
});

describe("expandDocument — record selection", () => {
  const table = parseCsv(fiveRecordCsv);

  it("expands only the requested records, keeping their 1-based suffixes", () => {
    const { documents, warnings } = expandDocument(parseDocument(postcard), table, {
      recordNumbers: [2, 3, 4],
    });

    expect(documents).toHaveLength(3);
    expect(warnings).toEqual([]);
    expect(documents.map((document) => document.id)).toEqual([
      "fx-postcard-r2",
      "fx-postcard-r3",
      "fx-postcard-r4",
    ]);
    expect(paragraphTexts(documents[0]!, "s-address-r2")[0]).toBe("Grace Hopper");
    expect(paragraphTexts(documents[2]!, "s-legal-r4")).toEqual(["ZIP 02138"]);
  });

  it("keeps source record indices in warnings for a subset", () => {
    const doc = parseDocument(postcard);
    doc.stories["s-headline"]!.paragraphs[0]!.runs = [{ text: "Hi {{Nickname}}" }];

    const { warnings } = expandDocument(doc, table, { recordNumbers: [3] });

    expect(warnings).toContainEqual(
      expect.objectContaining({ code: "unknown-field", field: "Nickname", recordIndex: 2 }),
    );
  });

  it("returns no documents for an empty selection", () => {
    const { documents, warnings } = expandDocument(parseDocument(postcard), table, {
      recordNumbers: [],
    });

    expect(documents).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("rejects a record number outside the table", () => {
    expect(() => expandDocument(parseDocument(postcard), table, { recordNumbers: [0] })).toThrow(
      RangeError,
    );
    expect(() => expandDocument(parseDocument(postcard), table, { recordNumbers: [6] })).toThrow(
      RangeError,
    );
    expect(() => expandDocument(parseDocument(postcard), table, { recordNumbers: [1.5] })).toThrow(
      RangeError,
    );
  });

  it("rejects a repeated record number instead of emitting duplicate ids", () => {
    expect(() => expandDocument(parseDocument(postcard), table, { recordNumbers: [2, 2] })).toThrow(
      RangeError,
    );
  });
});
