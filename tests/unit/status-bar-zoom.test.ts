/**
 * The status bar prints the zoom percentage exactly once (#465).
 *
 * Before this change the bar carried a static `<span data-testid="zoom-level">` beside a
 * `<select data-testid="zoom-select">`, both showing the same number, so the bar read
 * `[-] 155% [+] [155% ▾]` — two readouts that could (and eventually would) disagree. The span is
 * gone and the preset select is the single readout; this test is what makes "the span came back"
 * fail instead of silently duplicating the number again.
 *
 * It renders the real component through `react-dom/server` rather than a browser: this suite has no
 * DOM, and the claims here are structural. Note that zustand's `getServerSnapshot` is
 * `getInitialState`, so the markup is painted from the store's initial state — the percentage is
 * therefore asserted as `round(state.zoom * 100)`, which is the value the component derives. That
 * the select tracks a *live* zoom change (click, keyboard, wheel, fit) is proven in a real browser
 * by `tests/e2e/zoom-statusbar.spec.ts`.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { StatusBar } from "../../apps/web/src/components/StatusBar.js";
import { ZOOM_STOPS, useDocumentStore } from "../../apps/web/src/state/documentStore.js";

function renderStatusBar(): string {
  return renderToStaticMarkup(
    createElement(StatusBar, { theme: "dark", onToggleTheme: () => undefined }),
  );
}

/** How many times `needle` appears in `haystack` (an element count for a test id, in practice). */
function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** The whole `<select …>…</select>` the zoom readout is, or null when the bar has none. */
function zoomSelect(markup: string): string | null {
  return markup.match(/<select[^>]*data-testid="zoom-select"[\s\S]*?<\/select>/)?.[0] ?? null;
}

interface RenderedOption {
  value: string;
  label: string;
  selected: boolean;
}

function optionsOf(select: string): RenderedOption[] {
  return [...select.matchAll(/<option value="(\d+)"( selected="")?>([^<]*)<\/option>/g)].map(
    (match) => ({
      value: match[1]!,
      selected: match[2] === ' selected=""',
      label: match[3]!,
    }),
  );
}

const PERCENT_STOPS = ZOOM_STOPS.map((stop) => String(Math.round(stop * 100)));

describe("the status bar zoom readout", () => {
  const markup = renderStatusBar();

  it("renders the select once, and renders no second readout beside it", () => {
    const select = zoomSelect(markup);
    expect(select, "the zoom preset select is not in the status bar").not.toBeNull();

    // One element carries the readout's test id, and it is a select (a control that also sets it).
    expect(occurrences(markup, 'data-testid="zoom-select"')).toBe(1);
    expect(select).toContain("<select");

    // The static span that printed the same number is what #465 removed: its return is a regression
    // that shows up as a second percentage in the bar, not as a failing interaction test.
    expect(occurrences(markup, 'data-testid="zoom-level"')).toBe(0);
  });

  it("prints the current percentage as the selected option", () => {
    const select = zoomSelect(markup);
    if (select === null) throw new Error("the status bar has no zoom readout");

    const percent = Math.round(useDocumentStore.getState().zoom * 100);
    const selected = optionsOf(select).filter((option) => option.selected);

    // Exactly one option is checked — "the readout" is unambiguous.
    expect(selected).toHaveLength(1);
    expect(selected[0]!.value).toBe(String(percent));
    expect(selected[0]!.label).toBe(`${percent}%`);
  });

  it("offers the store's zoom stops, each labelled as its own percentage", () => {
    const select = zoomSelect(markup);
    if (select === null) throw new Error("the status bar has no zoom readout");

    const options = optionsOf(select);
    // The preset menu is ZOOM_STOPS, so the two cannot drift; the list is ascending.
    expect(options.map((option) => option.value)).toEqual(PERCENT_STOPS);
    // The grammar is `zoom * 100` rounded: a label that is not its own value would be a second,
    // stale number in the same element.
    for (const option of options) {
      expect(option.label).toBe(`${option.value}%`);
    }
    expect(options.length).toBe(PERCENT_STOPS.length);
  });
});
