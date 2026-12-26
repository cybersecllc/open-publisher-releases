/**
 * Non-destructive text case (#481).
 *
 * The document model stores the authored string; a run's `textTransform` asks the engine to *draw*
 * and *measure* different glyphs without rewriting that string. This module is the one place the
 * mapping from authored text to laid-out text lives, so the breaker, the vertical metrics, the
 * cursor arithmetic and both renderers all see the same characters.
 *
 * ## Rules
 *
 *   - `uppercase` / `lowercase` use JavaScript's locale-independent `toUpperCase`/`toLowerCase`
 *     (Unicode default case mapping), so a document lays out identically on every machine and in
 *     every locale — `toLocaleUpperCase` would make the result depend on the process locale.
 *   - `capitalize` uppercases the first letter of every word and leaves every other character
 *     untouched. A word starts at the beginning of the text or after whitespace; punctuation does
 *     not start a word (`"don't"` → `"Don't"`, `"a-b"` → `"A-b"`), which is the rule a
 *     word-processor applies and the one authors expect from a text-case button.
 *   - `none` returns the input unchanged, which lets callers skip the copy entirely.
 *
 * Case mapping can change a string's length (`ß` → `SS`). That is why the transform is applied to
 * a *copy of the paragraph* before layout (see `transformParagraph` in `layout.ts`): character
 * offsets, `endCursor` and the chain cache then all count code points of the text as laid out,
 * which is what `LAYOUT_CONTRACT.md` §3.1 promises, instead of drifting between two strings.
 */
import type { TextTransform } from "@opub/core";

/** True for the whitespace the breaker treats as an inter-word gap (space and tab). */
function isWordSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n";
}

/**
 * Applies `transform` to `text`; `previous` is the code point immediately before `text` in the
 * laid-out paragraph (needed so `capitalize` does not forget a word that started in an earlier
 * run). Returns the input string itself for `none`, so callers can compare by identity.
 */
export function applyTextTransform(
  text: string,
  transform: TextTransform,
  previous?: string,
): string {
  switch (transform) {
    case "uppercase":
      return text.toUpperCase();
    case "lowercase":
      return text.toLowerCase();
    case "capitalize": {
      if (text === "") return text;
      let out = "";
      let atWordStart = previous === undefined || isWordSpace(previous);
      for (const ch of text) {
        out += atWordStart ? ch.toUpperCase() : ch;
        atWordStart = isWordSpace(ch);
      }
      return out;
    }
    case "none":
      return text;
  }
}

/** The last code point of `text`, or `previous` when `text` is empty. */
export function lastCodePoint(text: string, previous: string | undefined): string | undefined {
  let last: string | undefined;
  for (const ch of text) last = ch;
  return last ?? previous;
}
