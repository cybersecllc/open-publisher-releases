import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The shortcut cheat sheet must not drift from the detailed tables below it.
 *
 * `docs/SHORTCUTS.md` carries two lists of the same facts: a one-screen cheat sheet at the top and
 * the exhaustive tables (action, binding, status, implementation) underneath. The detail tables are
 * the source of truth; the cheat sheet is copied from them by hand. This test reads both back and
 * fails when a cheat-sheet row no longer has a matching detail row — the shape a shortcut takes when
 * it is added to one list and forgotten in the other.
 *
 * The check is deliberately one-directional. The detail tables also document pointer gestures and
 * unimplemented keys, which the cheat sheet intentionally leaves out; what it may never do is
 * advertise a row the detail tables do not carry.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shortcutsPath = path.join(root, "docs", "SHORTCUTS.md");

const CHEAT_HEADING = "## Cheat sheet";
const GROUPS = ["Edit", "View", "File", "Tools"];

interface Line {
  readonly text: string;
  readonly number: number;
}

interface Table {
  readonly header: readonly string[];
  readonly rows: readonly { readonly cells: readonly string[]; readonly line: number }[];
}

function stripFences(lines: readonly Line[]): Line[] {
  // Fenced code blocks contain `|` characters (the re-derivation commands); they are not tables.
  let fenced = false;
  const kept: Line[] = [];
  for (const line of lines) {
    if (line.text.trimStart().startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (!fenced) kept.push(line);
  }
  return kept;
}

function isSeparator(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function splitRow(text: string): string[] {
  const trimmed = text.trim();
  const inner = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  const body = inner.endsWith("|") ? inner.slice(0, -1) : inner;
  return body.split("|").map((cell) => cell.trim());
}

/** Every markdown table in `lines`, with the header row's cells. */
function tables(lines: readonly Line[]): Table[] {
  const body = stripFences(lines);
  const found: Table[] = [];
  let index = 0;
  while (index < body.length) {
    const line = body[index]!;
    const next = body[index + 1];
    if (
      line.text.trimStart().startsWith("|") &&
      next !== undefined &&
      splitRow(next.text).length > 0 &&
      isSeparator(splitRow(next.text))
    ) {
      const header = splitRow(line.text);
      const rows: { cells: string[]; line: number }[] = [];
      let cursor = index + 2;
      while (cursor < body.length && body[cursor]!.text.trimStart().startsWith("|")) {
        const entry = body[cursor]!;
        rows.push({ cells: splitRow(entry.text), line: entry.number });
        cursor += 1;
      }
      found.push({ header, rows });
      index = cursor;
      continue;
    }
    index += 1;
  }
  return found;
}

/** Comparison form for a binding: no formatting, `Mod` written as `Ctrl/Cmd`, tokens sorted. */
function bindingKeys(binding: string): string[] {
  return binding
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .split(/\s*,\s*|\s+or\s+/)
    .map((key) => key.replace(/\s+/g, "").replace(/^mod(?=\+|$)/, "ctrl/cmd"))
    .filter((key) => key.length > 0)
    .sort();
}

/** Comparison form for an action name: no formatting, collapsed whitespace, case-insensitive. */
function actionName(action: string): string {
  return action.replace(/`/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

async function readDocument(): Promise<{ cheat: Line[]; detail: Line[] }> {
  const text = await readFile(shortcutsPath, "utf8");
  const lines = text.split("\n").map((line, index) => ({ text: line, number: index + 1 }));

  const start = lines.findIndex((line) => line.text.trim() === CHEAT_HEADING);
  expect(start, `docs/SHORTCUTS.md is missing its "${CHEAT_HEADING}" section`).toBeGreaterThan(-1);

  const after = lines.slice(start + 1);
  const endOffset = after.findIndex((line) => line.text.startsWith("## "));
  const end = endOffset === -1 ? lines.length : start + 1 + endOffset;

  const cheat = lines.slice(start + 1, end);
  expect(cheat.length, "the cheat sheet section is empty").toBeGreaterThan(0);
  return { cheat, detail: lines.slice(end) };
}

describe("shortcut cheat sheet", () => {
  it("is grouped into edit, view, file and tools", async () => {
    const { cheat } = await readDocument();
    const headings = cheat
      .filter((line) => line.text.startsWith("### "))
      .map((line) => line.text.slice(4).trim());

    for (const group of GROUPS) {
      expect(headings, `cheat sheet has no "### ${group}" group`).toContain(group);
    }
  });

  it("repeats every row in the detailed tables below it", async () => {
    const { cheat, detail } = await readDocument();

    const cheatTables = tables(cheat).filter((table) => table.header[0] === "Keys");
    expect(cheatTables.length, "the cheat sheet has no | Keys | Action | table").toBeGreaterThan(0);

    const detailTables = tables(detail).filter(
      (table) => table.header.includes("Action") && table.header.includes("Status"),
    );
    expect(
      detailTables.length,
      "the detailed section has no | Action | Binding | Status | table",
    ).toBeGreaterThan(0);

    const detailRows = detailTables.flatMap((table) => {
      const action = table.header.indexOf("Action");
      const binding = table.header.indexOf("Binding");
      const status = table.header.indexOf("Status");
      return table.rows.map((row) => ({
        action: actionName(row.cells[action] ?? ""),
        keys: bindingKeys(row.cells[binding] ?? ""),
        status: row.cells[status] ?? "",
        line: row.line,
      }));
    });

    const seen = new Set<string>();
    const problems: string[] = [];

    for (const table of cheatTables) {
      const keysIndex = table.header.indexOf("Keys");
      const actionIndex = table.header.indexOf("Action");

      for (const row of table.rows) {
        const keys = row.cells[keysIndex] ?? "";
        const action = row.cells[actionIndex] ?? "";
        const where = `docs/SHORTCUTS.md:${row.line} ("${keys}" → "${action}")`;

        const identity = `${actionName(action)}::${bindingKeys(keys).join(",")}`;
        if (seen.has(identity)) problems.push(`${where} is duplicated in the cheat sheet`);
        seen.add(identity);

        const candidates = detailRows.filter((entry) => entry.action === actionName(action));
        if (candidates.length === 0) {
          problems.push(
            `${where} has no row with that Action in the detailed tables — add the detail row or drop the cheat-sheet row`,
          );
          continue;
        }

        const wanted = bindingKeys(keys);
        const sameKeys = candidates.some((entry) => entry.keys.join(",") === wanted.join(","));
        if (!sameKeys) {
          problems.push(
            `${where} binds ${wanted.join(", ")} but the detailed row binds ${candidates
              .map((entry) => entry.keys.join(", "))
              .join(" / ")} (lines ${candidates.map((entry) => entry.line).join(", ")})`,
          );
          continue;
        }

        const implemented = candidates.some((entry) => /implemented/i.test(entry.status));
        if (!implemented) {
          problems.push(
            `${where} is on the cheat sheet but the detailed row's status is "${candidates
              .map((entry) => entry.status.trim())
              .join(" / ")}"`,
          );
        }
      }
    }

    expect(problems).toEqual([]);
  });
});
