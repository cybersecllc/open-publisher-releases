/**
 * The built-in template manifest and the `createTemplate` factory.
 *
 * The manifest is the single list the editor's picker reads: stable id, human title, the page count
 * the document actually has, and the family the picker groups it under. `createTemplate` is the
 * only entry point callers need — it builds the authored document and runs it through
 * `parseDocument`, so a factory call can never hand back a document the rest of the app would
 * reject.
 */
import { parseDocument, type Document, type DocumentInput } from "@opub/core";

import { ADDRESS_LABELS_ID, buildAddressLabels } from "./addressLabels.js";
import { BLANK_A4_ID, buildBlankA4 } from "./blankA4.js";
import { BLANK_LETTER_ID, buildBlankLetter } from "./blankLetter.js";
import { BUSINESS_CARDS_ID, buildBusinessCards } from "./businessCards.js";
import { CERTIFICATE_ID, buildCertificate } from "./certificate.js";
import { EVENT_FLYER_ID, buildEventFlyer } from "./eventFlyer.js";
import { GREETING_CARD_ID, buildGreetingCard } from "./greetingCard.js";
import {
  GREETING_CARD_QUARTER_FOLD_ID,
  buildGreetingCardQuarterFold,
} from "./greetingCardQuarterFold.js";
import { NAME_BADGES_ID, buildNameBadges } from "./nameBadges.js";
import { NEWSLETTER_ID, buildNewsletter } from "./newsletter.js";
import { POSTCARD_ID, buildPostcard } from "./postcard.js";
import { SOCIAL_PROMO_SQUARE_ID, buildSocialPromoSquare } from "./socialPromoSquare.js";
import { TRI_FOLD_BROCHURE_ID, buildTriFoldBrochure } from "./triFoldBrochure.js";

/** Every built-in template id, in picker order. */
export const TEMPLATE_IDS = [
  BLANK_LETTER_ID,
  BLANK_A4_ID,
  TRI_FOLD_BROCHURE_ID,
  NEWSLETTER_ID,
  EVENT_FLYER_ID,
  BUSINESS_CARDS_ID,
  GREETING_CARD_ID,
  GREETING_CARD_QUARTER_FOLD_ID,
  CERTIFICATE_ID,
  POSTCARD_ID,
  NAME_BADGES_ID,
  ADDRESS_LABELS_ID,
  SOCIAL_PROMO_SQUARE_ID,
] as const;

/** A built-in template id. */
export type TemplateId = (typeof TEMPLATE_IDS)[number];

/** The grouping the picker uses; blank Letter and A4 are variants of one family. */
export type TemplateFamily =
  | "blank"
  | "brochure"
  | "newsletter"
  | "flyer"
  | "business-card"
  | "greeting-card"
  | "certificate"
  | "postcard"
  | "name-badge"
  | "label"
  | "social";

/** One row of {@link TEMPLATE_MANIFEST}. */
export interface TemplateManifestEntry {
  readonly id: TemplateId;
  readonly title: string;
  /** Number of pages the built document has; the manifest test pins this to `doc.pages.length`. */
  readonly pageCount: number;
  readonly family: TemplateFamily;
  readonly description: string;
}

/** Every built-in template, in picker order. */
export const TEMPLATE_MANIFEST: readonly TemplateManifestEntry[] = [
  {
    id: BLANK_LETTER_ID,
    title: "Blank US Letter",
    pageCount: 1,
    family: "blank",
    description: "A single 8.5 × 11 in page with a full-width body frame.",
  },
  {
    id: BLANK_A4_ID,
    title: "Blank A4",
    pageCount: 1,
    family: "blank",
    description: "A single A4 page with 20 mm margins and a body frame.",
  },
  {
    id: TRI_FOLD_BROCHURE_ID,
    title: "Tri-Fold Brochure",
    pageCount: 2,
    family: "brochure",
    description: "Two-sided US Letter landscape with three panels per side and fold guides.",
  },
  {
    id: NEWSLETTER_ID,
    title: "4-Page Newsletter",
    pageCount: 4,
    family: "newsletter",
    description: "Facing pages, a story linked across pages and numbered master pages.",
  },
  {
    id: EVENT_FLYER_ID,
    title: "Event Flyer",
    pageCount: 1,
    family: "flyer",
    description: "A portrait flyer with a headline band, details block and venue footer.",
  },
  {
    id: BUSINESS_CARDS_ID,
    title: "10-up Business Cards",
    pageCount: 1,
    family: "business-card",
    description: "Ten 3.5 × 2 in cards on one Letter sheet, ready to cut.",
  },
  {
    id: GREETING_CARD_ID,
    title: "Greeting Card",
    pageCount: 2,
    family: "greeting-card",
    description: "A half-fold card: outside and inside spreads with a centre fold guide.",
  },
  {
    id: GREETING_CARD_QUARTER_FOLD_ID,
    title: "Greeting Card (Quarter Fold)",
    pageCount: 4,
    family: "greeting-card",
    description:
      "A quarter-fold card: one Letter sheet folded twice into four 4.25 × 5.5 in panels, one page per panel.",
  },
  {
    id: CERTIFICATE_ID,
    title: "Certificate of Achievement",
    pageCount: 1,
    family: "certificate",
    description: "A landscape certificate with a double-rule border and signature rules.",
  },
  {
    id: POSTCARD_ID,
    title: "Postcard",
    pageCount: 2,
    family: "postcard",
    description: "Front and back of a 6 × 4 in postcard, with a stamp box and address block.",
  },
  {
    id: NAME_BADGES_ID,
    title: "6-up Event Name Badges",
    pageCount: 1,
    family: "name-badge",
    description:
      "Six 3.5 × 2.25 in badges on one Letter sheet, with name, organization and role merge fields.",
  },
  {
    id: ADDRESS_LABELS_ID,
    title: "30-up Address Labels",
    pageCount: 1,
    family: "label",
    description:
      "Thirty Avery 5160-compatible labels on one Letter sheet, with a three-line address merge block.",
  },
  {
    id: SOCIAL_PROMO_SQUARE_ID,
    title: "Social Promo Square",
    pageCount: 1,
    family: "social",
    description:
      "A 1080 × 1080 px post (810 × 810 pt) with a full-bleed field, an oversized headline and a handle strip for Instagram, LinkedIn or Facebook.",
  },
];

/** Builders, keyed by id. Typed as a record over the id union so a missing builder fails to compile. */
const BUILDERS: Readonly<Record<TemplateId, () => DocumentInput>> = {
  [BLANK_LETTER_ID]: buildBlankLetter,
  [BLANK_A4_ID]: buildBlankA4,
  [TRI_FOLD_BROCHURE_ID]: buildTriFoldBrochure,
  [NEWSLETTER_ID]: buildNewsletter,
  [EVENT_FLYER_ID]: buildEventFlyer,
  [BUSINESS_CARDS_ID]: buildBusinessCards,
  [GREETING_CARD_ID]: buildGreetingCard,
  [GREETING_CARD_QUARTER_FOLD_ID]: buildGreetingCardQuarterFold,
  [CERTIFICATE_ID]: buildCertificate,
  [POSTCARD_ID]: buildPostcard,
  [NAME_BADGES_ID]: buildNameBadges,
  [ADDRESS_LABELS_ID]: buildAddressLabels,
  [SOCIAL_PROMO_SQUARE_ID]: buildSocialPromoSquare,
};

/** True when `value` is a built-in template id. */
export function isTemplateId(value: string): value is TemplateId {
  return (TEMPLATE_IDS as readonly string[]).includes(value);
}

/** The manifest row for `id`, or `undefined` for an id this build does not know. */
export function getTemplateEntry(id: string): TemplateManifestEntry | undefined {
  return TEMPLATE_MANIFEST.find((entry) => entry.id === id);
}

/**
 * Builds a fresh, schema-valid document for `id`.
 *
 * Throws for an unknown id rather than guessing a default: a picker that passes a stale id should
 * fail loudly. Each call returns an independent object, so callers may mutate their copy.
 */
export function createTemplate(id: TemplateId): Document {
  const build = BUILDERS[id];
  if (build === undefined) {
    throw new Error(
      `Unknown template id "${String(id)}"; expected one of ${TEMPLATE_IDS.join(", ")}`,
    );
  }
  return parseDocument(build());
}
