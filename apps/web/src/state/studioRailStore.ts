/**
 * Where the Studio rail is pointing (#210) — the one piece of rail state two components share.
 *
 * `LeftStudioRail.tsx` used to own its tab state outright, which was fine while every destination
 * was only reachable from the rail itself. The icon picker changes that: `Insert → Icon…` lives in
 * `Toolbar.tsx`, a sibling of the rail in `App.tsx`, and it has to focus the Elements → Icons
 * drawer rather than open a modal. A store is the smallest honest way to say "the shell points the
 * rail somewhere" without threading props through `App` for one button.
 *
 * The transitions themselves stay in `components/studioRail.ts` (pure, unit-tested); this module
 * only holds them and adds the two commands the toolbar needs — focus a tab, focus a section.
 * There is still exactly one `DocumentStore`; this store owns UI placement and nothing else.
 */
import { create } from "zustand";

import {
  INITIAL_STUDIO_RAIL,
  studioRailAfterClick,
  type StudioElementsSection,
  type StudioRailState,
  type StudioTab,
} from "../components/studioRail.js";

interface StudioRailStoreState {
  readonly rail: StudioRailState;
  readonly elementsSection: StudioElementsSection;
  /** A click on a rail icon: switches destination, or collapses/expands the active one. */
  clickTab: (tab: StudioTab) => void;
  /** Point the rail at a destination and make sure the drawer is showing it. */
  openTab: (tab: StudioTab) => void;
  /** Point the rail at Elements and select one of its sub-sections (`Insert → Icon…`). */
  focusElements: (section: StudioElementsSection) => void;
  setElementsSection: (section: StudioElementsSection) => void;
}

export const useStudioRailStore = create<StudioRailStoreState>()((set) => ({
  rail: INITIAL_STUDIO_RAIL,
  elementsSection: "insert",

  clickTab: (tab) => set((state) => ({ rail: studioRailAfterClick(state.rail, tab) })),
  openTab: (tab) => set({ rail: { tab, drawerOpen: true } }),
  focusElements: (section) =>
    set({ rail: { tab: "elements", drawerOpen: true }, elementsSection: section }),
  setElementsSection: (section) => set({ elementsSection: section }),
}));

/**
 * Focuses the Elements → Icons drawer from outside React (the toolbar's Insert menu handler).
 * The rail is mounted for the life of the shell, so it re-renders on the new state.
 */
export function focusStudioIconPicker(): void {
  useStudioRailStore.getState().focusElements("icons");
}
