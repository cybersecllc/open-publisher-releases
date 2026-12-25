/**
 * Business Information profile (issue #260) — the small-business details a user enters once and
 * every template reuses: organization, tagline, address, phone, email and website.
 *
 * The record is deliberately **not** part of the document model. It belongs to the person, not the
 * file, so it never travels inside a `.opub` a user shares; the editor persists it separately and
 * bakes the values into the story text when a document is created. This module is the pure half:
 *
 *   - {@link BusinessInfo} — the record. Every field is optional; a blank field is absent, not
 *     `""`, because "not filled in yet" and "deliberately empty" must be distinguishable.
 *   - {@link businessInfoToken} — the placeholder a template authors for a key: `{{organization}}`.
 *   - {@link businessInfoPlaceholders} — the business keys a document actually uses, in
 *     first-appearance order.
 *   - {@link applyBusinessInfo} — substitutes them, or rejects the whole apply with the list of
 *     keys that have no value. Substitution is all-or-nothing: a half-filled profile must not print
 *     a fake sample address next to a real phone number.
 *   - {@link parseBusinessInfo} — trims input and drops blanks (what the settings form stores).
 *
 * ## Reuse of mail merge, not a parallel placeholder engine
 *
 * A business placeholder **is** a mail-merge field: the token grammar, `{{{{` escaping, the rule
 * that tokens may straddle runs, and reserved layout tokens are the ones `mailmerge.ts` already
 * implements. Rather than duplicate that scanner, this module lowers the profile to a
 * `MailMergeRecord` and binds paragraphs with `bindParagraph`. Two consequences follow, and both
 * are intentional:
 *
 *   - Fields that are not business keys (`{{FirstName}}`, `{{pageNumber}}`) are left exactly as
 *     authored. A template can therefore mix business placeholders with mail-merge fields.
 *   - Ids, geometry, styles and asset references are never scanned — only story run text — so a
 *     profile cannot make a document point at another asset.
 *
 * ## Empty profile vs. partial profile
 *
 * No profile saved at all (`{}`, or every field blank) leaves the document untouched: a template's
 * own sample text is what a first-time user sees. A profile with at least one value but a business
 * placeholder it cannot resolve is rejected with `{ ok: false, unresolved }`, and the caller shows
 * which fields to fill in. That is the difference between "nothing configured" and "half
 * configured", and it is why the empty case is a success while the partial case is a failure.
 *
 * Browser-safe: no DOM, no `node:` imports, no clock. `structuredClone` ships in every target
 * runtime (Node 22+, evergreen browsers).
 */
import { z } from "zod";

import { bindParagraph, listMergeFields, type MailMergeRecord } from "./mailmerge.js";
import type { Document } from "./schema.js";

/** Every profile key, in the order the settings form and the rejection list use. */
export const BUSINESS_INFO_KEYS = [
  "organization",
  "tagline",
  "address",
  "phone",
  "email",
  "website",
] as const;

/** One profile key. */
export type BusinessInfoKey = (typeof BUSINESS_INFO_KEYS)[number];

const BusinessInfoValueSchema = z.string().max(500);

/**
 * The profile as stored: every field optional, values already trimmed by `parseBusinessInfo`.
 *
 * `max(500)` is a guard against a paste accident turning a settings form into a document-sized
 * blob; a real address, phone or URL is far below it.
 */
export const BusinessInfoSchema = z
  .object({
    organization: BusinessInfoValueSchema.optional(),
    tagline: BusinessInfoValueSchema.optional(),
    address: BusinessInfoValueSchema.optional(),
    phone: BusinessInfoValueSchema.optional(),
    email: BusinessInfoValueSchema.optional(),
    website: BusinessInfoValueSchema.optional(),
  })
  .strict();

/** A saved Business Information profile. Absent or blank fields are simply not present. */
export type BusinessInfo = Readonly<z.infer<typeof BusinessInfoSchema>>;

/** The profile a first-time user has: nothing. Applying it leaves every template untouched. */
export const EMPTY_BUSINESS_INFO: BusinessInfo = {};

/** True when `value` is one of the six profile keys. */
export function isBusinessInfoKey(value: string): value is BusinessInfoKey {
  return (BUSINESS_INFO_KEYS as readonly string[]).includes(value);
}

/** The placeholder a template authors for `key` — `businessInfoToken("phone")` → `"{{phone}}"`. */
export function businessInfoToken(key: BusinessInfoKey): string {
  return `{{${key}}}`;
}

/**
 * Validates and normalises profile input: values are trimmed, and blank, non-string or unknown
 * fields are dropped rather than rejected.
 *
 * This is the reader for data from `localStorage`, which a previous version of the app (or another
 * tab, or a hand-edited entry) may have written in a shape this build does not know. Dropping what
 * cannot be used is the rule the Brand Kit applies to an older record, and it means a corrupt
 * entry costs the user a re-type rather than a crash. `BusinessInfoSchema` is still the strict
 * validator: the command path uses it directly, so an API caller that passes `{ phone: 7 }` is
 * refused with `invalid-command` instead of silently losing the field.
 *
 * Throws a `ZodError` when a string field exceeds the stored-length limit.
 */
export function parseBusinessInfo(input: unknown): BusinessInfo {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return {};
  const source = input as Record<string, unknown>;
  const candidate: Record<string, string> = {};
  for (const key of BUSINESS_INFO_KEYS) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    // Structure before type: an old record may hold a number or an object where a string belongs.
    if (typeof value !== "string") continue;
    candidate[key] = value;
  }
  const parsed = BusinessInfoSchema.parse(candidate);
  const trimmed: Record<string, string> = {};
  for (const key of BUSINESS_INFO_KEYS) {
    const value = parsed[key];
    if (value === undefined) continue;
    const clean = value.trim();
    if (clean !== "") trimmed[key] = clean;
  }
  return trimmed;
}

/** The non-empty fields as a mail-merge record, so binding reuses the merge-field scanner. */
export function businessInfoRecord(info: BusinessInfo): MailMergeRecord {
  const record: Record<string, string> = {};
  for (const key of BUSINESS_INFO_KEYS) {
    const value = info[key];
    if (value === undefined) continue;
    const clean = value.trim();
    if (clean !== "") record[key] = clean;
  }
  return record;
}

/**
 * The business placeholders a document uses, in first-appearance order.
 *
 * Scans the same way binding does (`listMergeFields`), so `{{{{organization}}` escapes are not
 * placeholders, a token split across runs is found, and reserved layout tokens are ignored.
 */
export function businessInfoPlaceholders(doc: Document): readonly BusinessInfoKey[] {
  return listMergeFields(doc).names.filter(isBusinessInfoKey);
}

/** What `applyBusinessInfo` did, or why it refused. */
export type BusinessInfoApplyResult =
  | {
      /** Every business placeholder resolved (or there were none). */
      readonly ok: true;
      /** The substituted document — the input object itself when nothing needed substituting. */
      readonly document: Document;
      /** The keys that were substituted, in document order. */
      readonly applied: readonly BusinessInfoKey[];
    }
  | {
      readonly ok: false;
      /** Business placeholders the profile has no value for, in document order. */
      readonly unresolved: readonly BusinessInfoKey[];
    };

/**
 * Substitutes a document's business placeholders with `info`.
 *
 * All-or-nothing. The document is never mutated, and on rejection the caller still holds the
 * original document — a partially filled document would print a sample address beside a real
 * phone number, which is worse than refusing.
 *
 * - No business placeholders in the document → success, `applied: []`, the same document object.
 * - Empty profile (no non-empty field) → success, `applied: []`, the same document object. A
 *   template keeps its authored sample text until the user saves a profile.
 * - Otherwise every placeholder must have a value or the result is `{ ok: false, unresolved }`.
 */
export function applyBusinessInfo(doc: Document, info: BusinessInfo): BusinessInfoApplyResult {
  const present = businessInfoPlaceholders(doc);
  if (present.length === 0) return { ok: true, document: doc, applied: [] };

  const record = businessInfoRecord(info);
  // No profile at all: leave the template untouched so its sample text is what the user sees.
  if (Object.keys(record).length === 0) return { ok: true, document: doc, applied: [] };

  const unresolved = present.filter((key) => record[key] === undefined);
  if (unresolved.length > 0) return { ok: false, unresolved };

  const next = structuredClone(doc);
  for (const story of Object.values(next.stories)) {
    story.paragraphs = story.paragraphs.map(
      (paragraph) => bindParagraph(paragraph, record).paragraph,
    );
  }
  return { ok: true, document: next, applied: present };
}
