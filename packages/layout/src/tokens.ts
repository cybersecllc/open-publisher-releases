/**
 * Dynamic token expansion for text, run before measurement so a substituted value reflows like
 * real text.
 *
 * Two token families exist:
 *
 *   - **Page tokens** — `{{pageNumber}}` and `{{pageCount}}` are resolved from the layout context,
 *     so the same story renders "Page 1 of 3" on the first page and "Page 3 of 3" on the last.
 *   - **Merge fields** — any other `{{Field}}` is looked up in the supplied record. A field that is
 *     not present is *left exactly as written* and reported as a warning, because silently blanking
 *     it would turn a typo into invisible data loss.
 *
 * Whitespace inside the braces is ignored (`{{ pageNumber }}` is the same token), and a token is
 * only recognised when the braces are balanced with no nested braces. Everything else is literal
 * text and passes through untouched.
 *
 * The module is pure and browser-safe: no `node:*` imports, no module-level mutable state, and the
 * result depends only on the two arguments. Warnings are emitted in first-appearance order and
 * deduplicated by field name within one call; the caller deduplicates across the whole layout.
 */

/** Values the caller supplies when expanding a single piece of text. */
export interface TokenContext {
  /** 1-based page number of the page being laid out. */
  readonly pageNumber: number;
  /** Total number of pages in the document. */
  readonly pageCount: number;
  /** Mail-merge record; omitted when the document is not being previewed/exported as a merge. */
  readonly record?: Record<string, string>;
}

/** A non-fatal problem found while expanding tokens. */
export interface TokenWarning {
  readonly code: "unknown-merge-field";
  /** The field name as written between the braces, with surrounding whitespace removed. */
  readonly field: string;
  readonly message: string;
}

/** The expanded text plus any warnings produced while expanding it. */
export interface ExpandedTokens {
  readonly text: string;
  readonly warnings: TokenWarning[];
}

/**
 * Braces, a name with no braces, closing braces.
 *
 * The body is greedy and there is no `\s*` on either side: `rawName.trim()` below already strips
 * the padding, and the old `/\{\{\s*([^{}]*?)\s*\}\}/` had three quantifiers competing over the
 * same whitespace, so an unterminated `{{` followed by N spaces backtracked O(N³) — untrusted
 * merge text could freeze the editor (see `tokens.test.ts`). One greedy class cannot backtrack
 * into itself here: `[^{}]*` either reaches the `}}` or fails the whole attempt.
 */
const TOKEN_PATTERN = /\{\{([^{}]*)\}\}/g;

/** True when `record` has the field as an own property (never a prototype member). */
function hasField(record: Record<string, string>, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, field);
}

/**
 * Expands every token in `text`.
 *
 * Page tokens win over a record field of the same name, so a CSV header called `pageNumber` can
 * never shadow the real page number. Unknown fields keep their literal token and produce one
 * warning per field name, in first-appearance order.
 */
export function expandTokens(text: string, ctx: TokenContext): ExpandedTokens {
  // Fast path: almost every run in a real document has no token at all. Keeping it allocation-free
  // matters because this runs once per run on every layout pass (see the performance guard).
  if (!text.includes("{{")) return { text, warnings: [] };

  const warnings: TokenWarning[] = [];
  const reported = new Set<string>();

  const expanded = text.replace(TOKEN_PATTERN, (token: string, rawName: string): string => {
    const field = rawName.trim();
    if (field.length === 0) return token;

    if (field === "pageNumber") return String(ctx.pageNumber);
    if (field === "pageCount") return String(ctx.pageCount);

    if (ctx.record !== undefined && hasField(ctx.record, field)) {
      return ctx.record[field] as string;
    }

    if (!reported.has(field)) {
      reported.add(field);
      warnings.push({
        code: "unknown-merge-field",
        field,
        message: `unknown merge field "${field}"`,
      });
    }
    // Unknown: keep the token exactly as authored.
    return token;
  });

  return { text: expanded, warnings };
}
