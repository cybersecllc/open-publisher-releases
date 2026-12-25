/**
 * Numeric OTEL builder spend — the record a milestone/release gate checklist embeds (#157).
 *
 * Gate evidence used to carry prose ("spend was low"), which cannot be summed, compared across
 * milestones or checked against the ledger. This schema makes the numbers the only accepted form:
 * every record names the session, the issue it built, the model and the token/USD totals reported by
 * OTEL, and every field is a non-negative integer or a non-negative USD amount. `strict()` rejects an
 * unknown key, so a typo such as `input_token` fails instead of silently dropping the number.
 *
 * Pure and browser-safe; no `node:` imports, no I/O. Read the numbers from `state.db`
 * (`session_model_usage`) — see LESSONS 16 — and paste the summary into the gate issue.
 */

import { z } from "zod";

const nonNegativeInt = z.number().int().nonnegative();
const nonNegativeUsd = z.number().nonnegative();

/** One builder session's spend, as reported by the OTEL/`state.db` ledger. */
export const BuilderSpendRecordSchema = z
  .object({
    /** Session id from the ledger. */
    session: z.string().min(1),
    /** The issue this session was building; positive, because unassigned spend is not gate evidence. */
    issue: z.number().int().positive(),
    /** Resolved model, e.g. `deepseek/deepseek-v4.1-flash-1017`. */
    model: z.string().min(1),
    inputTokens: nonNegativeInt,
    outputTokens: nonNegativeInt,
    /** Cached input tokens, when the provider reports them. Absent means 0. */
    cachedInputTokens: nonNegativeInt.default(0),
    /** Total USD for the session, at the ledger's precision (not rounded to cents). */
    usd: nonNegativeUsd,
  })
  .strict();

export type BuilderSpendRecord = z.infer<typeof BuilderSpendRecordSchema>;

/** Per-issue roll-up. `usd` keeps the ledger's precision so per-PR cost stays comparable. */
export interface BuilderSpend {
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  usd: number;
}

export interface BuilderSpendSummary extends BuilderSpend {
  /** One entry per issue, ascending by issue number. */
  byIssue: { issue: number; spend: BuilderSpend }[];
}

const emptySpend = (): BuilderSpend => ({
  sessions: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  usd: 0,
});

function add(target: BuilderSpend, record: BuilderSpendRecord): void {
  target.sessions += 1;
  target.inputTokens += record.inputTokens;
  target.outputTokens += record.outputTokens;
  target.cachedInputTokens += record.cachedInputTokens;
  target.usd += record.usd;
}

/**
 * Total and per-issue spend for a set of records. Totals are exact sums (no rounding), so a gate
 * checklist can compare them to the ledger rather than to a separately rounded display value.
 */
export function summariseBuilderSpend(records: readonly BuilderSpendRecord[]): BuilderSpendSummary {
  const total = emptySpend();
  const issues = new Map<number, BuilderSpend>();

  for (const record of records) {
    add(total, record);
    let issue = issues.get(record.issue);
    if (!issue) {
      issue = emptySpend();
      issues.set(record.issue, issue);
    }
    add(issue, record);
  }

  return {
    ...total,
    byIssue: [...issues.entries()]
      .sort(([a], [b]) => a - b)
      .map(([issue, spend]) => ({ issue, spend })),
  };
}

/**
 * One line for a gate checklist: `3 sessions · 31,204 in / 4,988 out (12,000 cached) · $0.0412`.
 * Thousands separators and four decimal places are for reading; keep `summariseBuilderSpend` for
 * the numbers you assert on.
 */
export function formatBuilderSpend(spend: BuilderSpend): string {
  const n = (value: number) => value.toLocaleString("en-US");
  const cached = spend.cachedInputTokens > 0 ? ` (${n(spend.cachedInputTokens)} cached)` : "";
  return `${n(spend.sessions)} session${spend.sessions === 1 ? "" : "s"} · ${n(spend.inputTokens)} in / ${n(spend.outputTokens)} out${cached} · $${spend.usd.toFixed(4)}`;
}
