/**
 * The Studio rail's tab state (#269) — the part of `LeftStudioRail.tsx` that is worth a unit test.
 *
 * The rail is a 48px icon column beside a 220px drawer that shows exactly one destination at a
 * time. The two rules the shell promises are pure transitions and live here, away from JSX:
 *
 *   - clicking a *different* icon opens the drawer on that destination;
 *   - clicking the *active* icon collapses the drawer and leaves the destination selected, so
 *     opening it again returns to where the user was rather than resetting to Pages.
 *
 * Keeping them as data-in/data-out means `tests/web-studio-rail.test.ts` can pin both without a
 * DOM, and the component itself only reads the result.
 */

/** The four destinations in the rail, in top-to-bottom order. */
export const STUDIO_TABS = ["pages", "elements", "brand", "layers"] as const;

export type StudioTab = (typeof STUDIO_TABS)[number];

/** The Pages destination's own sub-switch: page thumbnails, or the document's master pages. */
export const STUDIO_PAGES_SECTIONS = ["pages", "masters"] as const;

export type StudioPagesSection = (typeof STUDIO_PAGES_SECTIONS)[number];

/**
 * The Elements destination's sub-switch (#210): the list of insert entry points, or the offline
 * icon picker itself. The picker is a section rather than a modal, so `Insert → Icon…` in the
 * toolbar focuses it here instead of opening an overlay over the canvas.
 */
export const STUDIO_ELEMENTS_SECTIONS = ["insert", "icons"] as const;

export type StudioElementsSection = (typeof STUDIO_ELEMENTS_SECTIONS)[number];

export interface StudioRailState {
  readonly tab: StudioTab;
  readonly drawerOpen: boolean;
}

/**
 * What the shell mounts with: Pages open, because page thumbnails are the rail's oldest job and
 * every existing document flow starts there.
 */
export const INITIAL_STUDIO_RAIL: StudioRailState = { tab: "pages", drawerOpen: true };

/**
 * The rail after `tab` is clicked. The drawer always ends up showing `tab`; a click on the tab
 * that is already active is the collapse/expand gesture, so it flips `drawerOpen` and keeps the
 * selection.
 */
export function studioRailAfterClick(state: StudioRailState, tab: StudioTab): StudioRailState {
  if (state.tab === tab) return { tab: state.tab, drawerOpen: !state.drawerOpen };
  return { tab, drawerOpen: true };
}

/** True when `tab` is the one the drawer is showing (an active-but-collapsed tab is not). */
export function isStudioTabShowing(state: StudioRailState, tab: StudioTab): boolean {
  return state.drawerOpen && state.tab === tab;
}
