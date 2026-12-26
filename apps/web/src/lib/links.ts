/**
 * Link input rules shared by the Inspector's object-link and run-link controls (#487).
 *
 * `LinkSchema` in `@opub/core` accepts only `https:`, `http:` and `mailto:` URLs, and refuses
 * whitespace or control characters outright (a viewer strips them before resolving the URI). The
 * UI checks the same two rules before dispatching so an unacceptable value leaves Apply disabled
 * with an explanation instead of becoming a command the engine silently refuses.
 */
const LINK_SCHEMES = /^(https?|mailto):/i;

/** True when `href` would pass `LinkSchema`'s checks for a `{ kind: "url" }` link. */
export function isLinkHref(href: string): boolean {
  if (!LINK_SCHEMES.test(href)) return false;
  // Scanned rather than matched: a character class over the control range trips no-control-regex.
  for (const character of href) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}
