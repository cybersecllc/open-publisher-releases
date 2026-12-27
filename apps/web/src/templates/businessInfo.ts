/**
 * Business Information auto-fill for a *new* document (issue #260).
 *
 * The saved profile lives in `io/businessInfo.ts`; `@opub/core`'s `applyBusinessInfo` owns the
 * `{{organization}}`-style token substitution used by the live-document `ApplyBusinessInfo`
 * command. This module is the third piece the issue asks for: filling the **bundled templates**
 * when the user creates a document from the picker.
 *
 * ## Why sample copy, not tokens
 *
 * The shipped templates (`packages/templates`) author readable sample contact details, not
 * `{{key}}` tokens: a first-time user must see a finished-looking business card, and a document
 * full of literal `{{email}}` text would be a regression. So the templates' sample lines are the
 * placeholders, declared once in {@link TEMPLATE_CONTACT_SAMPLES}. Substitution is exact-match
 * only — a line (or whole paragraph) that equals a declared sample is replaced, and nothing else
 * is touched. Prose that merely mentions a riverside works is left alone.
 *
 * Authored `{{key}}` tokens are still honoured (a custom template may use them): the paragraph is
 * bound through core's `bindParagraph`, so a token split across runs resolves the same way the
 * live command resolves it.
 *
 * ## Contract (pinned by `tests/unit/business-info.test.ts`)
 *
 *   1. **Pure.** The input document is never mutated. A changed document is a new object tree; an
 *      unchanged one is returned by reference.
 *   2. **No profile, no change.** With every field blank the document is byte-identical to the
 *      template — sample copy and all — so a user who never filled the form sees the template as
 *      authored.
 *   3. **Per field.** Only the fields that are non-empty are substituted; a saved phone number
 *      must not stop the sample address from staying where it is. This is deliberately *not* the
 *      all-or-nothing rule of the live command: a new document has to open with whatever the user
 *      has filled in so far.
 *   4. **Idempotent.** The sample text a field replaced is gone, so applying the same profile
 *      twice produces the same document (the second call returns its input by reference).
 *   5. **Story text only.** Ids, geometry, styles and asset references are never touched.
 *
 * Because the document has not been opened yet, applying here is a plain function call rather
 * than a typed command: nothing live is mutated, so there is nothing to undo. The live-document
 * path ({@link businessInfoUpdateCommands}, issue #588) reuses the same substitution and turns the
 * changed stories into `UpdateText` commands for one `executeBatch`, so a single undo reverts
 * every value the profile wrote.
 */
import {
  BUSINESS_INFO_KEYS,
  bindParagraph,
  businessInfoPlaceholders,
  businessInfoRecord,
  type BusinessInfo,
  type BusinessInfoKey,
  type Command,
  type Document,
  type Paragraph,
  type Story,
} from "@opub/core";

/** One piece of bundled-template sample copy that a profile field replaces. */
export interface TemplateContactSample {
  readonly key: BusinessInfoKey;
  /** The exact authored text this field stands in for. */
  readonly text: string;
  /**
   * `"line"` matches one `\n`-separated line inside a run (the contact blocks); `"paragraph"`
   * matches the whole paragraph text (a multi-line address is one value, not two lines to guess).
   */
  readonly scope: "line" | "paragraph";
}

/**
 * The sample contact copy the bundled templates author, keyed to the profile field it stands for.
 *
 * Read from `packages/templates` (business cards, tri-fold brochure, newsletter, postcard, event
 * flyer). A template that adds new sample copy must add it here; a template that swaps sample copy
 * for `{{key}}` tokens needs nothing.
 */
export const TEMPLATE_CONTACT_SAMPLES: readonly TemplateContactSample[] = [
  { key: "organization", text: "Riverside Works", scope: "line" },
  { key: "address", text: "14 Mill Lane\nRiverside, CA 92501", scope: "paragraph" },
  { key: "email", text: "jordan@riversideworks.example", scope: "line" },
  { key: "email", text: "hello@riversideworks.example", scope: "line" },
  { key: "phone", text: "(951) 555-0142", scope: "line" },
  { key: "website", text: "riversideworks.example", scope: "line" },
];

/** What {@link applyBusinessInfo} changed, so the caller can report it. */
export interface BusinessInfoFillResult {
  /** The document to open: the input itself when no field had anything to fill. */
  readonly document: Document;
  /** The profile fields that were substituted, in `BUSINESS_INFO_KEYS` order. */
  readonly applied: readonly BusinessInfoKey[];
}

/**
 * Replaces a run's exact sample lines. Returns `null` when the run did not change, so an
 * untouched paragraph keeps its run objects (and the caller can return the document by reference).
 */
function fillRunText(
  text: string,
  record: Readonly<Record<string, string>>,
  applied: Set<BusinessInfoKey>,
): string | null {
  let next = text;
  for (const sample of TEMPLATE_CONTACT_SAMPLES) {
    const value = record[sample.key];
    if (value === undefined) continue;

    if (sample.scope === "paragraph") {
      if (next === sample.text) {
        next = value;
        applied.add(sample.key);
      }
      continue;
    }

    if (!next.includes(sample.text)) continue;
    const lines = next.split("\n");
    let changed = false;
    const filled = lines.map((line) => {
      if (line !== sample.text) return line;
      changed = true;
      applied.add(sample.key);
      return value;
    });
    if (changed) next = filled.join("\n");
  }
  return next === text ? null : next;
}

/** One paragraph with both placeholder grammars resolved; the same object when nothing matched. */
function fillParagraph(
  paragraph: Paragraph,
  record: Readonly<Record<string, string>>,
  applied: Set<BusinessInfoKey>,
): Paragraph {
  // `bindParagraph` handles `{{key}}` tokens (including a token split across runs) and leaves
  // unknown fields, like `{{FirstName}}`, exactly as authored.
  const bound = bindParagraph(paragraph, record).paragraph;

  let runsChanged = false;
  const runs = bound.runs.map((run) => {
    const filled = fillRunText(run.text, record, applied);
    if (filled === null) return run;
    runsChanged = true;
    return { ...run, text: filled };
  });

  if (!runsChanged) return bound;
  return { ...bound, runs };
}

/**
 * Fills a freshly built document with the saved Business Information profile.
 *
 * Pure and side-effect free: call it on the new document *before* it is adopted by the document
 * store. See the module header for the full contract.
 */
export function applyBusinessInfo(doc: Document, info: BusinessInfo): BusinessInfoFillResult {
  const record = businessInfoRecord(info);
  if (Object.keys(record).length === 0) return { document: doc, applied: [] };

  // Token placeholders the document already asks for, so `applied` reports them whether or not
  // this particular call is the one that substitutes them (it always is — binding is one pass).
  const tokenKeys = new Set<BusinessInfoKey>(businessInfoPlaceholders(doc));
  const applied = new Set<BusinessInfoKey>();

  let storiesChanged = false;
  const stories: Record<string, Story> = {};
  for (const [storyId, story] of Object.entries(doc.stories)) {
    let paragraphsChanged = false;
    const paragraphs = story.paragraphs.map((paragraph) => {
      const filled = fillParagraph(paragraph, record, applied);
      if (filled !== paragraph) paragraphsChanged = true;
      return filled;
    });
    if (!paragraphsChanged) {
      stories[storyId] = story;
      continue;
    }
    storiesChanged = true;
    stories[storyId] = { ...story, paragraphs };
  }

  if (!storiesChanged) return { document: doc, applied: [] };

  for (const key of tokenKeys) {
    if (record[key] !== undefined) applied.add(key);
  }

  return {
    document: { ...doc, stories },
    applied: BUSINESS_INFO_KEYS.filter((key) => applied.has(key)),
  };
}

/** What {@link businessInfoUpdateCommands} hands to `DocumentStore.executeBatch`. */
export interface BusinessInfoUpdatePlan {
  /** One `UpdateText` per story the substitution changes; empty when nothing matched. */
  readonly commands: readonly Command[];
  /** The profile fields that were substituted, in `BUSINESS_INFO_KEYS` order. */
  readonly applied: readonly BusinessInfoKey[];
}

/**
 * The open document's version of {@link applyBusinessInfo} (issue #588): the same substitution,
 * expressed as typed commands instead of a new document.
 *
 * The panel must never adopt the returned document directly — that would bypass the command
 * engine and lose undo. It dispatches every command in one `executeBatch`, which records ONE
 * history entry (#480), so a single Ctrl/Cmd+Z removes every substituted value. `UpdateText` is
 * the command the character panel already issues; a story the fill leaves alone keeps its object
 * identity and so contributes no command.
 */
export function businessInfoUpdateCommands(
  doc: Document,
  info: BusinessInfo,
): BusinessInfoUpdatePlan {
  const filled = applyBusinessInfo(doc, info);
  const commands: Command[] = [];
  for (const [storyId, story] of Object.entries(filled.document.stories)) {
    if (story === doc.stories[storyId]) continue;
    commands.push({ type: "UpdateText", storyId, paragraphs: story.paragraphs });
  }
  return { commands, applied: filled.applied };
}
