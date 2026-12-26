/** The built-in documents and the manifest the picker reads. */
export {
  TEMPLATE_IDS,
  TEMPLATE_MANIFEST,
  createTemplate,
  getTemplateEntry,
  isTemplateId,
  type TemplateFamily,
  type TemplateId,
  type TemplateManifestEntry,
} from "./manifest.js";

export { BLANK_LETTER_ID, buildBlankLetter } from "./blankLetter.js";
export { BLANK_A4_ID, buildBlankA4 } from "./blankA4.js";
export { TRI_FOLD_BROCHURE_ID, buildTriFoldBrochure } from "./triFoldBrochure.js";
export { NEWSLETTER_ID, buildNewsletter } from "./newsletter.js";
export { EVENT_FLYER_ID, buildEventFlyer } from "./eventFlyer.js";
export { BUSINESS_CARDS_ID, buildBusinessCards } from "./businessCards.js";
export { GREETING_CARD_ID, buildGreetingCard } from "./greetingCard.js";
export {
  GREETING_CARD_QUARTER_FOLD_ID,
  QUARTER_FOLD_PANEL,
  buildGreetingCardQuarterFold,
} from "./greetingCardQuarterFold.js";
export { CERTIFICATE_ID, buildCertificate } from "./certificate.js";
export { POSTCARD_ID, buildPostcard } from "./postcard.js";
export { NAME_BADGES_ID, buildNameBadges } from "./nameBadges.js";
export { ADDRESS_LABELS_ID, buildAddressLabels } from "./addressLabels.js";
export { SOCIAL_PROMO_SQUARE_ID, buildSocialPromoSquare } from "./socialPromoSquare.js";
