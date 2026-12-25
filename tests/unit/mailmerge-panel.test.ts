/**
 * The mail-merge panel's own contract (#182), over the real modules the panel renders.
 *
 * Four things the panel promises, each derived from the source that ships rather than from a copy:
 *
 * - an imported CSV column is a click target whose insert is exactly `{{header}}` — no stray
 *   spaces, no second parser, the same `insertMergeToken` the field list uses;
 * - a CSV whose quoted cells contain CRLF still yields one record per line (the cell's newline
 *   stays inside the cell, normalised to `\n`), so records do not multiply on Windows exports;
 * - a column named for a reserved layout token (`pageNumber`/`pageCount`) is offered but not
 *   insertable, and the engine keeps skipping/passing those tokens, so a CSV column can never
 *   shadow the pager;
 * - the drawer's vertical insets equal the height of the shell chrome above and below it.
 *
 * The browser side of all this lives in `tests/e2e/mail-merge.spec.ts` (bounding boxes and a real
 * click); this file is the fast, deterministic half.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { bindFields, listMergeFields, type Story } from "@opub/core";
import { describe, expect, it } from "vitest";

import { csvColumnChip, importCsvText, insertMergeToken } from "../../apps/web/src/mailmerge/index";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function source(relativePath: string): string {
  return readFileSync(path.join(root, relativePath), "utf8");
}

describe("an imported CSV column is an insertable chip", () => {
  it("inserts exactly the column's token text and nothing else", () => {
    const chip = csvColumnChip("LastName");
    expect(chip.header).toBe("LastName");
    expect(chip.token).toBe("{{LastName}}");
    expect(chip.insertable).toBe(true);
    expect(chip.reason).toBeUndefined();

    // The click path: chip.header goes to `insertMergeToken`, the same helper the field list uses.
    const story: Story = { id: "s1", paragraphs: [{ id: "p1", runs: [{ text: "Dear " }] }] };
    const next = insertMergeToken(story, chip.header);
    const inserted = (next.paragraphs[0]?.runs ?? []).map((run) => run.text).join("");
    expect(inserted).toBe(`Dear ${chip.token}`);
    expect(inserted).toBe("Dear {{LastName}}");
    // The source story is untouched: the panel's edit is a fresh story for `UpdateText`.
    expect((story.paragraphs[0]?.runs ?? []).map((run) => run.text).join("")).toBe("Dear ");
  });

  it("keeps a header's own spelling in the token", () => {
    expect(csvColumnChip("First Name").token).toBe("{{First Name}}");
    expect(csvColumnChip("città").token).toBe("{{città}}");
  });
});

describe("CSV import with CRLF inside quoted cells", () => {
  it("yields one record per line, not one per physical line", () => {
    // Five physical lines, but three logical rows: header + two records. The middle cell holds a
    // CRLF pair that belongs to the record, not to the table.
    const text = 'First,Note\r\n"Ada","line one\r\nline two"\r\n"Grace","plain"\r\n';
    const result = importCsvText(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.headers).toEqual(["First", "Note"]);
    expect(result.recordCount).toBe(2);
    expect(result.table.rows.length).toBe(2);
    // CRLF inside a quoted cell becomes one `\n`: layout breaks lines on `\n` only, and a raw `\r`
    // would otherwise leak into the rendered frame.
    expect(result.table.rows[0]).toEqual({ First: "Ada", Note: "line one\nline two" });
    expect(result.table.rows[1]).toEqual({ First: "Grace", Note: "plain" });
  });

  it("keeps a quoted comma and an escaped quote in one cell", () => {
    const text = 'Name,Quote\r\n"Hopper, Grace","she said ""go"""\r\n';
    const result = importCsvText(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.recordCount).toBe(1);
    expect(result.table.rows[0]).toEqual({ Name: "Hopper, Grace", Quote: 'she said "go"' });
  });
});

describe("a reserved layout column cannot shadow the pager", () => {
  it("offers the column but refuses to insert its token", () => {
    for (const header of ["pageNumber", "pageCount"]) {
      const chip = csvColumnChip(header);
      expect(chip.token).toBe(`{{${header}}}`);
      expect(chip.insertable).toBe(false);
      expect(chip.reason).toContain("page layout");
    }
  });

  it("leaves the engine's own rule intact: skipped by the manifest, passed through by binding", () => {
    // The starter document's master-page footer is `Page {{pageNumber}} of {{pageCount}}`.
    const document = createStarterDocument();
    expect(listMergeFields(document).names).toEqual([]);

    // A record that *does* carry columns of those names still cannot bind them: the token is left
    // exactly as authored for the paginator, and no unknown-field warning is raised either.
    const bound = bindFields("Page {{pageNumber}} of {{pageCount}}, {{FirstName}}", {
      pageNumber: "42",
      pageCount: "7",
      FirstName: "Ada",
    });
    expect(bound.text).toBe("Page {{pageNumber}} of {{pageCount}}, Ada");
    expect(bound.warnings).toEqual([]);
  });

  it("still offers a normal column of the same CSV", () => {
    const text = "pageNumber,FirstName\r\n1,Ada\r\n";
    const result = importCsvText(text);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.table.headers.map((header) => csvColumnChip(header).insertable)).toEqual([
      false,
      true,
    ]);
  });
});

describe("the drawer clears the shell chrome", () => {
  /** The `h-<n>` height of the element carrying `testid`, in rem (Tailwind's 0.25rem step). */
  function chromeHeightRem(relativePath: string, testid: string): number {
    const file = source(relativePath);
    const lines = file.split("\n");
    const anchor = lines.findIndex((line) => line.includes(`data-testid="${testid}"`));
    expect(anchor, `${testid} should be marked in ${relativePath}`).toBeGreaterThanOrEqual(0);
    for (const line of lines.slice(anchor, anchor + 8)) {
      const direct = /className="[^"]*\bh-(\d+)\b/.exec(line);
      if (direct?.[1] !== undefined) return Number(direct[1]) * 0.25;
      // A shared class constant (`className={BAR}`): read the constant's own class string.
      const indirect = /className=\{([A-Za-z0-9_]+)\}/.exec(line);
      const name = indirect?.[1];
      if (name === undefined) continue;
      const declaration = new RegExp(`const ${name} =\\s*\\n?\\s*"([^"]*)"`).exec(file);
      const height = declaration?.[1] === undefined ? null : /\bh-(\d+)\b/.exec(declaration[1]);
      if (height?.[1] !== undefined) return Number(height[1]) * 0.25;
    }
    throw new Error(`no h-<n> class next to data-testid="${testid}" in ${relativePath}`);
  }

  it("insets itself by the exact heights of the bars above and below it", () => {
    // The shell stacks its chrome as one flex column, so the drawer's offsets are the sum of what
    // sits above it and the height of what sits below it.
    const app = source("apps/web/src/App.tsx");
    const toolbarAt = app.indexOf("<Toolbar />");
    const quickFormatAt = app.indexOf("<QuickFormatBar />");
    const statusAt = app.indexOf("<StatusBar ");
    expect(toolbarAt).toBeGreaterThan(-1);
    expect(quickFormatAt).toBeGreaterThan(toolbarAt);
    expect(statusAt).toBeGreaterThan(quickFormatAt);

    const above =
      chromeHeightRem("apps/web/src/components/Toolbar.tsx", "toolbar") +
      chromeHeightRem("apps/web/src/components/QuickFormatBar.tsx", "quick-format-bar");
    const below = chromeHeightRem("apps/web/src/components/StatusBar.tsx", "status-bar");

    const panel = source("apps/web/src/components/MailMergePanel.tsx");
    // `inset-y-0` is what covered both bars; the drawer must not go back to it. Only the className
    // strings are scanned - the file's own comment names the removed token on purpose.
    const classAttrs = panel.match(/className=\{?[`"][^`"]*[`"]\}?/g) ?? [];
    expect(classAttrs.length).toBeGreaterThan(0);
    expect(classAttrs.some((value) => value.includes("inset-y-0"))).toBe(false);
    const top = /top-\[([\d.]+)rem\]/.exec(panel);
    const bottom = /bottom-\[([\d.]+)rem\]/.exec(panel);
    expect(top?.[1]).toBe(String(above));
    expect(bottom?.[1]).toBe(String(below));
  });
});
