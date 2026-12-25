/**
 * The `Space` pan modifier (#217): when may a space-held left-drag pan the pasteboard?
 *
 * `Pasteboard` asks this one question twice — when the key arms the modifier and when the press
 * consumes it — so the rules are pinned here rather than inside the component: the space bar must
 * reach a focused text field and must not start a pan while a text-edit session owns the keyboard,
 * even if focus has slipped off the overlay's `<textarea>`.
 */
import { describe, expect, it } from "vitest";

import { spacePanAllowed } from "../../apps/web/src/editing/shortcuts.js";

const BODY = { tagName: "BODY" };
const PAGE = { tagName: "DIV" };
const TEXTAREA = { tagName: "TEXTAREA" };
const TEXT_INPUT = { tagName: "INPUT", type: "text" };
const SELECT = { tagName: "SELECT" };
const CONTENTEDITABLE = { tagName: "DIV", isContentEditable: true };
const ARIA_TEXTBOX = {
  tagName: "DIV",
  getAttribute: (name: string) => (name === "role" ? "textbox" : null),
};
const CHECKBOX = { tagName: "INPUT", type: "checkbox" };
const RANGE = { tagName: "INPUT", type: "range" };

describe("spacePanAllowed", () => {
  it("arms the pan on the canvas, with no session open", () => {
    expect(spacePanAllowed(BODY, false)).toBe(true);
    expect(spacePanAllowed(PAGE, false)).toBe(true);
  });

  it("yields to every kind of text-entry focus", () => {
    for (const target of [TEXTAREA, TEXT_INPUT, SELECT, CONTENTEDITABLE, ARIA_TEXTBOX]) {
      expect(spacePanAllowed(target, false)).toBe(false);
    }
  });

  it("stands down while a text-edit session is open, wherever focus sits", () => {
    // The overlay commits on the next outside press, so that press must edit, not pan — even when
    // focus has already left the overlay's textarea.
    expect(spacePanAllowed(BODY, true)).toBe(false);
    expect(spacePanAllowed(PAGE, true)).toBe(false);
    expect(spacePanAllowed(TEXTAREA, true)).toBe(false);
  });

  it("keeps non-text inputs and plain objects as pan surfaces", () => {
    expect(spacePanAllowed(CHECKBOX, false)).toBe(true);
    expect(spacePanAllowed(RANGE, false)).toBe(true);
    expect(spacePanAllowed(null, false)).toBe(true);
    expect(spacePanAllowed(undefined, false)).toBe(true);
  });
});
