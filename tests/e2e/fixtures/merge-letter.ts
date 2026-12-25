import { parseDocument, serializeOpub } from "../../../packages/core/src/index.js";

/**
 * The document the mail-merge spec opens: a one-page letter that already carries two merge fields
 * (`FirstName`, `Company`) in its text frames.
 *
 * It is built with the real `@opub/core` writer, the same way `file-io.spec.ts` builds its fixtures,
 * so the bytes the editor opens are exactly what File → Save would produce — no hand-rolled JSON.
 * The starter document has no record fields (only the reserved `{{pageNumber}}`/`{{pageCount}}`),
 * so without this fixture the panel's field list would be empty and click-to-insert untestable.
 */

/** Story text as it appears on the page, for assertions that do not go through the DOM. */
export const MERGE_LETTER_TEXT = {
  title: "Welcome, {{FirstName}}",
  bodyFirst: "Your order at {{Company}} is ready to collect.",
  bodySecond: "Bring this letter with you.",
} as const;

/** The record fields the fixture letter uses, in first-appearance order. */
export const MERGE_LETTER_FIELDS = ["FirstName", "Company"] as const;

const STORY_TITLE = "story_title";
const STORY_BODY = "story_body";

/** A one-page `.opub` letter with `{{FirstName}}` and `{{Company}}` in its two text frames. */
export function mergeLetterOpub(): Buffer {
  const document = parseDocument({
    schemaVersion: 1,
    id: "doc_merge_letter",
    title: "Merge Letter",
    displayUnit: "in",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {
      [STORY_TITLE]: {
        id: STORY_TITLE,
        paragraphs: [
          {
            id: "title-p1",
            runs: [{ text: MERGE_LETTER_TEXT.title, fontSizePt: 24, fontWeight: 700 }],
          },
        ],
      },
      [STORY_BODY]: {
        id: STORY_BODY,
        paragraphs: [
          {
            id: "body-p1",
            lineHeight: 1.35,
            runs: [{ text: MERGE_LETTER_TEXT.bodyFirst, fontSizePt: 12 }],
          },
          {
            id: "body-p2",
            spaceBeforePt: 12,
            lineHeight: 1.35,
            runs: [{ text: MERGE_LETTER_TEXT.bodySecond, fontSizePt: 12 }],
          },
        ],
      },
    },
    pages: [
      {
        id: "page_1",
        objects: [
          {
            id: "title-frame",
            type: "text",
            x: 54,
            y: 54,
            width: 504,
            height: 40,
            storyId: STORY_TITLE,
          },
          {
            id: "body-frame",
            type: "text",
            x: 54,
            y: 120,
            width: 504,
            height: 160,
            storyId: STORY_BODY,
          },
        ],
      },
    ],
  });
  return Buffer.from(serializeOpub({ document, assets: {} }));
}
