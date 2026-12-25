import { describe, expect, it } from "vitest";

import {
  BuilderSpendRecordSchema,
  formatBuilderSpend,
  summariseBuilderSpend,
  type BuilderSpendRecord,
} from "../src/index.js";

const record = (overrides: Partial<BuilderSpendRecord> = {}): BuilderSpendRecord =>
  BuilderSpendRecordSchema.parse({
    session: "sess-1",
    issue: 157,
    model: "deepseek/deepseek-v4.1-flash-1017",
    inputTokens: 12000,
    outputTokens: 800,
    usd: 0.0412,
    ...overrides,
  });

describe("BuilderSpendRecordSchema", () => {
  it("accepts a numeric record and defaults cached input to zero", () => {
    expect(record()).toEqual({
      session: "sess-1",
      issue: 157,
      model: "deepseek/deepseek-v4.1-flash-1017",
      inputTokens: 12000,
      outputTokens: 800,
      cachedInputTokens: 0,
      usd: 0.0412,
    });
  });

  it("rejects prose or a typo instead of dropping the number", () => {
    expect(() =>
      BuilderSpendRecordSchema.parse({
        session: "sess-1",
        issue: 157,
        model: "deepseek",
        input_token: 12000,
        outputTokens: 800,
        usd: 0.04,
      }),
    ).toThrow();
  });

  it.each([
    ["negative input", { inputTokens: -1 }],
    ["fractional input", { inputTokens: 1.5 }],
    ["negative usd", { usd: -0.01 }],
    ["zero issue", { issue: 0 }],
    ["empty session", { session: "" }],
  ])("rejects %s", (_label, overrides) => {
    expect(() =>
      BuilderSpendRecordSchema.parse({
        session: "sess-1",
        issue: 157,
        model: "deepseek",
        inputTokens: 1,
        outputTokens: 1,
        usd: 0.01,
        ...overrides,
      }),
    ).toThrow();
  });
});

describe("summariseBuilderSpend", () => {
  it("sums totals and rolls up per issue in ascending order", () => {
    const summary = summariseBuilderSpend([
      record({ session: "b", issue: 159, inputTokens: 100, outputTokens: 10, usd: 0.01 }),
      record({ session: "a", issue: 157, inputTokens: 200, outputTokens: 20, usd: 0.02 }),
      record({ session: "c", issue: 157, inputTokens: 300, outputTokens: 30, usd: 0.03 }),
    ]);

    expect(summary).toMatchObject({
      sessions: 3,
      inputTokens: 600,
      outputTokens: 60,
      cachedInputTokens: 0,
      usd: 0.06,
    });
    expect(summary.byIssue.map(({ issue }) => issue)).toEqual([157, 159]);
    expect(summary.byIssue[0]!.spend).toMatchObject({ sessions: 2, inputTokens: 500, usd: 0.05 });
    expect(summary.byIssue[1]!.spend).toMatchObject({ sessions: 1, inputTokens: 100, usd: 0.01 });
  });

  it("returns zero totals for an empty gate", () => {
    expect(summariseBuilderSpend([])).toEqual({
      sessions: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      usd: 0,
      byIssue: [],
    });
  });
});

describe("formatBuilderSpend", () => {
  it("prints the numeric line a checklist embeds", () => {
    const spend = summariseBuilderSpend([
      record({ inputTokens: 31204, outputTokens: 4988, cachedInputTokens: 12000, usd: 0.0412 }),
    ]);
    expect(formatBuilderSpend(spend)).toBe(
      "1 session · 31,204 in / 4,988 out (12,000 cached) · $0.0412",
    );
  });

  it("pluralises sessions and omits a zero cache", () => {
    const spend = summariseBuilderSpend([record(), record({ session: "sess-2" })]);
    expect(formatBuilderSpend(spend)).toBe("2 sessions · 24,000 in / 1,600 out · $0.0824");
  });
});
