/**
 * Record-range selection for the mail-merge panel (#36): the pure span helpers and the store
 * transitions the From/To inputs and the preview stepper drive.
 *
 * The range is inclusive and 0-based internally; the panel shows 1-based numbers. Clamping lives
 * in one place (`clampRecordRange`) so a typed number that is out of bounds, out of order or not a
 * number can never leave the preview pointing at a record the export will not include.
 */
import { beforeEach, describe, expect, it } from "vitest";

import type { CsvTable } from "@opub/core";

import {
  clampRecordRange,
  describeRecordRange,
  rangeRecordCount,
  selectRecordRange,
} from "../../apps/web/src/mailmerge/index";
import { useMailMergeStore } from "../../apps/web/src/state/mailMergeStore";

const CSV = "First,Last\nAda,L\nGrace,H\nKatherine,J\nDorothy,V\nMary,J\n";

function table(): CsvTable {
  return {
    headers: ["Name"],
    rows: [{ Name: "a" }, { Name: "b" }, { Name: "c" }, { Name: "d" }, { Name: "e" }],
  };
}

describe("clampRecordRange", () => {
  it("keeps an in-bounds span and orders an inverted one", () => {
    expect(clampRecordRange(1, 3, 5)).toEqual({ start: 1, end: 3 });
    expect(clampRecordRange(3, 1, 5)).toEqual({ start: 1, end: 3 });
  });

  it("clamps outside the table and truncates fractions", () => {
    expect(clampRecordRange(-4, 99, 5)).toEqual({ start: 0, end: 4 });
    expect(clampRecordRange(2.9, 3.1, 5)).toEqual({ start: 2, end: 3 });
    expect(clampRecordRange(7, 8, 5)).toEqual({ start: 4, end: 4 });
  });

  it("is empty for an empty table", () => {
    expect(clampRecordRange(0, 3, 0)).toEqual({ start: 0, end: -1 });
    expect(rangeRecordCount(clampRecordRange(0, 3, 0))).toBe(0);
  });
});

describe("rangeRecordCount and describeRecordRange", () => {
  it("counts inclusively", () => {
    expect(rangeRecordCount({ start: 1, end: 3 })).toBe(3);
    expect(rangeRecordCount({ start: 2, end: 2 })).toBe(1);
    expect(rangeRecordCount({ start: 2, end: -1 })).toBe(0);
  });

  it("labels a subset and the full span", () => {
    expect(describeRecordRange({ start: 1, end: 3 }, 5)).toBe("Records 2–4 of 5 (3 records)");
    expect(describeRecordRange({ start: 0, end: 4 }, 5)).toBe("All 5 records");
    expect(describeRecordRange({ start: 0, end: 0 }, 1)).toBe("All 1 record");
    expect(describeRecordRange({ start: 0, end: -1 }, 0)).toBe("No records selected");
  });
});

describe("selectRecordRange", () => {
  it("slices the rows inclusively and keeps the headers", () => {
    const selected = selectRecordRange(table(), { start: 1, end: 3 });
    expect(selected.headers).toEqual(["Name"]);
    expect(selected.rows).toEqual([{ Name: "b" }, { Name: "c" }, { Name: "d" }]);
  });

  it("returns no rows for an empty span", () => {
    expect(selectRecordRange(table(), { start: 0, end: -1 }).rows).toEqual([]);
  });
});

describe("mailMergeStore record range", () => {
  beforeEach(() => useMailMergeStore.getState().clear());

  it("selects every record on import and starts on the first", () => {
    useMailMergeStore.getState().loadCsv(CSV, "five.csv");
    const state = useMailMergeStore.getState();
    expect(state.table?.rows).toHaveLength(5);
    expect({ start: state.rangeStart, end: state.rangeEnd }).toEqual({ start: 0, end: 4 });
    expect(state.recordIndex).toBe(0);
  });

  it("clamps the preview into the selected range", () => {
    const store = useMailMergeStore.getState();
    store.loadCsv(CSV, "five.csv");
    store.setRange(1, 3);
    useMailMergeStore.getState().setRecordIndex(9);
    expect(useMailMergeStore.getState().recordIndex).toBe(3);
    useMailMergeStore.getState().setRecordIndex(0);
    expect(useMailMergeStore.getState().recordIndex).toBe(1);
  });

  it("pulls an out-of-range preview back when the range shrinks", () => {
    const store = useMailMergeStore.getState();
    store.loadCsv(CSV, "five.csv");
    store.setRecordIndex(4);
    useMailMergeStore.getState().setRange(0, 2);
    expect(useMailMergeStore.getState().recordIndex).toBe(2);
  });

  it("clamps a typed range and survives a refused import", () => {
    const store = useMailMergeStore.getState();
    store.loadCsv(CSV, "five.csv");
    store.setRange(3, 99);
    expect({
      start: useMailMergeStore.getState().rangeStart,
      end: useMailMergeStore.getState().rangeEnd,
    }).toEqual({
      start: 3,
      end: 4,
    });

    store.loadCsv("First,Last\nAda\n", "ragged.csv");
    const state = useMailMergeStore.getState();
    expect(state.table).toBeNull();
    expect({ start: state.rangeStart, end: state.rangeEnd }).toEqual({ start: 0, end: -1 });
    expect(state.recordIndex).toBe(0);
  });
});
