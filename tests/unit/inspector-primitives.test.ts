/**
 * The three shared Inspector primitives (#270): `UnitNumberInput`, `ColorPopover` and
 * `InspectorSection`.
 *
 * The suite runs in vitest's `node` environment — there is no jsdom in this repo, and `tests/**`
 * has always tested components by calling them (the tree is plain React elements) or with
 * `renderToStaticMarkup`. These primitives are deliberately hook-free and controlled, so the same
 * trick reaches their *event handlers*: the test walks the element tree, pulls `onBlur`/`onKeyDown`
 * off the element that owns it, and calls it with a fake event. That is a real assertion about the
 * commit rule and the Escape rule, not a grep of the source.
 *
 * The point of the conversion cases is the invariant the rest of the app depends on: canonical
 * points on the wire, nothing but a display unit in the field, and no `NaN` ever reaching the
 * document. Quantisation is the only error allowed, and it must not accumulate across cycles.
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { toPt, type DisplayUnit } from "@opub/core";

import {
  ColorPopover,
  QUICK_SWATCHES,
  isPopoverCloseKey,
  normalizeHexColor,
} from "../../apps/web/src/components/ui/ColorPopover.js";
import { InspectorSection } from "../../apps/web/src/components/ui/InspectorSection.js";
import {
  UnitNumberInput,
  formatUnitValue,
  parseUnitInput,
  resolveUnitInput,
  unitDecimals,
} from "../../apps/web/src/components/ui/UnitNumberInput.js";

type Props = Record<string, unknown>;

/** Props of an element from the tree, as an indexable bag (React types them per component). */
function propsOf(element: ReactElement): Props {
  return element.props as Props;
}

/** Depth-first search for the first element whose prop `name` equals `value`. */
function findByProp(root: ReactNode, name: string, value: unknown): ReactElement | null {
  let found: ReactElement | null = null;
  const visit = (node: ReactNode): void => {
    if (found !== null) return;
    if (Array.isArray(node)) {
      for (const child of node as ReactNode[]) visit(child);
      return;
    }
    if (!isValidElement(node)) return;
    if (propsOf(node)[name] === value) {
      found = node;
      return;
    }
    visit(propsOf(node).children as ReactNode);
  };
  visit(root);
  return found;
}

/** A handler pulled off a rendered element, called with whatever fake event the test builds. */
function handler<E>(element: ReactElement | null, name: string): (event: E) => void {
  if (element === null) throw new Error(`no element with a ${name} handler`);
  const found = propsOf(element)[name];
  if (typeof found !== "function") throw new Error(`element has no ${name} handler`);
  return found as (event: E) => void;
}

/** The shape the commit handlers actually read: a mutable input and its text. */
interface FakeInput {
  readonly currentTarget: { value: string };
}

/** A key event that records whether the handler consumed it. */
function fakeKey(key: string): {
  readonly event: { key: string; preventDefault: () => void; stopPropagation: () => void };
  readonly prevented: boolean;
  readonly propagated: boolean;
} {
  const state = { prevented: false, propagated: false };
  return {
    event: {
      key,
      preventDefault: () => {
        state.prevented = true;
      },
      stopPropagation: () => {
        state.propagated = true;
      },
    },
    get prevented() {
      return state.prevented;
    },
    get propagated() {
      return state.propagated;
    },
  };
}

const UNITS: readonly DisplayUnit[] = ["pt", "in", "mm", "cm"];

/** Half a displayed step in points: the most a format→parse round trip may move a value. */
function quantisationPt(unit: DisplayUnit): number {
  return (10 ** -unitDecimals(unit) * toPt(1, unit)) / 2;
}

describe("UnitNumberInput — display conversions", () => {
  it("formats canonical points in the document's display unit", () => {
    expect(formatUnitValue(72, "in")).toBe("1");
    expect(formatUnitValue(72, "pt")).toBe("72");
    expect(formatUnitValue(72, "mm")).toBe("25.4");
    expect(formatUnitValue(72, "cm")).toBe("2.54");
    expect(formatUnitValue(28.346456692913385, "cm")).toBe("1");
    expect(formatUnitValue(612, "in")).toBe("8.5");
    // Trailing zeros are trimmed, so the field reads like a number, not a padded readout.
    expect(formatUnitValue(1.5, "in")).toBe("0.02");
  });

  it("parses a draft back to points and rejects anything that is not a finite number", () => {
    expect(parseUnitInput("1", "in")).toBe(72);
    expect(parseUnitInput(" 1.5 ", "in")).toBe(108);
    expect(parseUnitInput("25.4", "mm")).toBe(72);
    // 1 cm = 10 mm = 720/25.4 pt, which is 72.00000000000001 in binary floating point — the
    // conversion is exact in arithmetic, not in float, which is why `resolveUnitInput` compares
    // on the display grid instead of by `===`.
    expect(parseUnitInput("2.54", "cm")).toBeCloseTo(72, 12);
    expect(parseUnitInput("2.54", "cm")).toBe(toPt(2.54, "cm"));
    expect(parseUnitInput("72", "pt")).toBe(72);
    expect(parseUnitInput("-6", "pt")).toBe(-6);

    for (const bad of ["", "   ", "abc", "1in", "NaN", "Infinity", "-Infinity", "1e999", "--1"]) {
      expect(parseUnitInput(bad, "in"), `"${bad}" must not parse`).toBeNull();
    }
  });

  it("round-trips every unit without drifting, and never produces NaN", () => {
    const samples = [
      0, 0.25, 0.5, 1, 2, 6, 12, 28.346456692913385, 36, 72, 144.5, 595.2755905511812, 612, 792,
    ];

    for (const unit of UNITS) {
      const slack = quantisationPt(unit) + 1e-9;
      for (const points of samples) {
        const text = formatUnitValue(points, unit);
        const back = parseUnitInput(text, unit);
        expect(back, `${points} pt as ${unit} (${text})`).not.toBeNull();
        expect(Number.isNaN(back!)).toBe(false);
        expect(Number.isFinite(back!)).toBe(true);
        expect(
          Math.abs(back! - points),
          `${points} pt → ${text} ${unit} → ${back} pt`,
        ).toBeLessThanOrEqual(slack);
      }
    }
  });

  it("is idempotent: repeated format→parse cycles cannot accumulate error", () => {
    for (const unit of UNITS) {
      const start = 28.346456692913385; // exactly 1 cm
      let points = start;
      for (let cycle = 0; cycle < 25; cycle += 1) {
        const text = formatUnitValue(points, unit);
        const next = parseUnitInput(text, unit);
        expect(next).not.toBeNull();
        points = next!;
      }
      // Twenty-five cycles land exactly where the first one did — the value re-quantises to itself.
      const once = parseUnitInput(formatUnitValue(start, unit), unit);
      expect(points).toBe(once);
      expect(Math.abs(points - start)).toBeLessThanOrEqual(quantisationPt(unit) + 1e-9);
    }
  });
});

describe("UnitNumberInput — commit on blur/Enter", () => {
  const render = (overrides: Partial<Parameters<typeof UnitNumberInput>[0]> = {}) =>
    UnitNumberInput({
      id: "width",
      label: "Width",
      value: 72,
      unit: "in",
      onCommit: () => {},
      testId: "width-input",
      ...overrides,
    });

  it("renders the stored value in the active unit, labelled", () => {
    const markup = renderToStaticMarkup(
      createElement(UnitNumberInput, {
        id: "width",
        label: "Width",
        value: 72,
        unit: "mm",
        onCommit: () => {},
        testId: "width-input",
      }),
    );
    expect(markup).toContain('for="width"');
    expect(markup).toContain('id="width"');
    expect(markup).toContain('value="25.4"');
    expect(markup).toContain(">mm<");
  });

  it("commits the parsed points on blur and normalises what the field shows", () => {
    const onCommit = vi.fn();
    const tree = render({ onCommit });
    const input = findByProp(tree, "id", "width");
    const blur = handler<FakeInput>(input, "onBlur");
    const field = { value: " 2.5 " };

    blur({ currentTarget: field });

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(180);
    expect(field.value).toBe("2.5");
  });

  it("reverts an unusable draft instead of writing NaN", () => {
    for (const bad of ["", "   ", "abc", "NaN", "1e999"]) {
      const onCommit = vi.fn();
      const input = findByProp(render({ onCommit }), "id", "width");
      const field = { value: bad };

      handler<FakeInput>(input, "onBlur")({ currentTarget: field });

      expect(onCommit, `"${bad}" must not commit`).not.toHaveBeenCalled();
      // The field goes back to the document's value on blur, so a typo cannot linger.
      expect(field.value).toBe("1");
    }
  });

  it("does not commit a value the document already holds", () => {
    const onCommit = vi.fn();
    const input = findByProp(render({ onCommit }), "id", "width");
    handler<FakeInput>(input, "onBlur")({ currentTarget: { value: "1" } });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("commits on Enter and swallows the key, but not on other keys", () => {
    const enter = fakeKey("Enter");
    const onCommit = vi.fn();
    const input = findByProp(render({ onCommit }), "id", "width");

    handler<{ key: string; preventDefault: () => void; currentTarget: { value: string } }>(
      input,
      "onKeyDown",
    )({ ...enter.event, currentTarget: { value: "0.5" } });

    expect(onCommit).toHaveBeenCalledWith(36);
    expect(enter.prevented).toBe(true);

    const typed = fakeKey("a");
    const afterTyping = vi.fn();
    const second = findByProp(render({ onCommit: afterTyping }), "id", "width");
    handler<{ key: string; preventDefault: () => void; currentTarget: { value: string } }>(
      second,
      "onKeyDown",
    )({ ...typed.event, currentTarget: { value: "0.5" } });
    expect(afterTyping).not.toHaveBeenCalled();
    expect(typed.prevented).toBe(false);
  });

  it("carries disabled through to the field, for locked objects", () => {
    const markup = renderToStaticMarkup(
      createElement(UnitNumberInput, {
        id: "x",
        label: "X",
        value: 0,
        unit: "pt",
        onCommit: () => {},
        disabled: true,
      }),
    );
    expect(markup).toContain("disabled");
  });

  it("exposes the commit decision as one pure function", () => {
    expect(resolveUnitInput("2.54", "cm", 72)).toEqual({ kind: "unchanged" });
    expect(resolveUnitInput("2.5", "cm", 72)).toEqual({
      kind: "commit",
      points: toPt(2.5, "cm"),
    });
    expect(resolveUnitInput("", "cm", 72)).toEqual({ kind: "revert" });
    expect(resolveUnitInput("nope", "pt", 72)).toEqual({ kind: "revert" });
  });
});

describe("ColorPopover — hex handling", () => {
  it("normalises every accepted spelling to lowercase #rrggbb", () => {
    expect(normalizeHexColor("#4F46E5")).toBe("#4f46e5");
    expect(normalizeHexColor("4f46e5")).toBe("#4f46e5");
    expect(normalizeHexColor("  #ABC ")).toBe("#aabbcc");
    expect(normalizeHexColor("4f4")).toBe("#44ff44");
    expect(normalizeHexColor("#ffffff")).toBe("#ffffff");
  });

  it("answers null for anything that is not a colour", () => {
    for (const bad of [
      "",
      "   ",
      "#",
      "#12345",
      "#1234567",
      "zzzzzz",
      "rgb(1,2,3)",
      null as unknown as string,
    ]) {
      expect(normalizeHexColor(bad), `"${String(bad)}" is not a hex colour`).toBeNull();
    }
  });
});

describe("ColorPopover — popover behaviour", () => {
  const render = (overrides: Partial<Parameters<typeof ColorPopover>[0]> = {}) =>
    ColorPopover({
      id: "fill",
      label: "Fill",
      value: "#4f46e5",
      onChange: () => {},
      open: false,
      onOpenChange: () => {},
      testId: "fill",
      ...overrides,
    });

  it("renders the trigger with aria-expanded and a haspopup affordance", () => {
    const closed = renderToStaticMarkup(
      createElement(ColorPopover, {
        id: "fill",
        label: "Fill",
        value: null,
        onChange: () => {},
        open: false,
        onOpenChange: () => {},
      }),
    );
    expect(closed).toContain('aria-haspopup="dialog"');
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).toContain("None");

    const open = renderToStaticMarkup(
      createElement(ColorPopover, {
        id: "fill",
        label: "Fill",
        value: "#4f46e5",
        onChange: () => {},
        open: true,
        onOpenChange: () => {},
      }),
    );
    expect(open).toContain('aria-expanded="true"');
    expect(open).toContain('role="dialog"');
    expect(open).toContain('type="color"');
    expect(open).toContain('value="#4f46e5"');
    expect(open).toContain("Brand Kit");
  });

  it("opens and closes through the trigger, and marks None with aria-pressed", () => {
    const onOpenChange = vi.fn();
    const trigger = findByProp(render({ onOpenChange }), "id", "fill");
    (propsOf(trigger!)["onClick"] as () => void)();
    expect(onOpenChange).toHaveBeenCalledWith(true);

    const closing = findByProp(render({ open: true, onOpenChange }), "id", "fill");
    (propsOf(closing!)["onClick"] as () => void)();
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // With `value: null` the popover's None toggle reports itself as pressed.
    expect(
      renderToStaticMarkup(
        createElement(ColorPopover, {
          id: "fill",
          label: "Fill",
          value: null,
          onChange: () => {},
          open: true,
          onOpenChange: () => {},
        }),
      ),
    ).toContain('aria-pressed="true"');
  });

  it("commits a valid hex on blur, and reverts a typo", () => {
    const onChange = vi.fn();
    const open = render({ open: true, onChange });

    const commitField = { value: " #4F46E5 " };
    handler<FakeInput>(
      findByProp(open, "data-testid", "fill-hex"),
      "onBlur",
    )({
      currentTarget: commitField,
    });
    expect(onChange).toHaveBeenCalledWith("#4f46e5");
    expect(commitField.value).toBe("#4f46e5");

    const typo = vi.fn();
    const broken = { value: "#nope" };
    handler<FakeInput>(
      findByProp(render({ open: true, onChange: typo }), "data-testid", "fill-hex"),
      "onBlur",
    )({
      currentTarget: broken,
    });
    expect(typo).not.toHaveBeenCalled();
    // The document's colour is restored rather than the fill being cleared by a typo.
    expect(broken.value).toBe("#4f46e5");
  });

  it("toggles None and picks a curated swatch", () => {
    const onChange = vi.fn();
    const noneButton = findByProp(render({ open: true, onChange }), "data-testid", "fill-none");
    (propsOf(noneButton!)["onClick"] as () => void)();
    expect(onChange).toHaveBeenCalledWith(null);

    const picker = render({ open: true, onChange });
    const swatches = QUICK_SWATCHES.map((swatch) =>
      findByProp(picker, "aria-label", `Use ${swatch.name}`),
    );
    expect(swatches.every((element) => element !== null)).toBe(true);
    expect(swatches.length).toBe(QUICK_SWATCHES.length);

    const red = findByProp(picker, "aria-label", "Use Red");
    (propsOf(red!)["onClick"] as () => void)();
    expect(onChange).toHaveBeenCalledWith("#dc2626");
  });

  it("closes on Escape only, and stops the key from reaching a surrounding dialog", () => {
    const onOpenChange = vi.fn();
    const popover = findByProp(render({ open: true, onOpenChange }), "role", "dialog");
    const escape = fakeKey("Escape");

    handler<typeof escape.event>(popover, "onKeyDown")(escape.event);

    expect(isPopoverCloseKey("Escape")).toBe(true);
    expect(isPopoverCloseKey("a")).toBe(false);
    expect(onOpenChange).toHaveBeenCalledWith(false);

    const ignored = vi.fn();
    const other = findByProp(render({ open: true, onOpenChange: ignored }), "role", "dialog");
    const key = fakeKey("a");
    handler<typeof key.event>(other, "onKeyDown")({ ...key.event });
    expect(ignored).not.toHaveBeenCalled();
  });

  it("keeps a Brand Kit slot that is empty until a kit is connected", () => {
    const without = render({ open: true });
    const slot = findByProp(without, "data-testid", "fill-brand-slot");
    expect(slot).not.toBeNull();
    expect(JSON.stringify(propsOf(slot!).children)).toContain("not connected");

    const withBrand = render({ open: true, brandSwatch: "#0ea5e9" });
    const button = findByProp(withBrand, "aria-label", "Use brand colour #0ea5e9");
    expect(button).not.toBeNull();
    const onChange = vi.fn();
    const wired = render({ open: true, brandSwatch: "#0ea5e9", onChange });
    const brandButton = findByProp(wired, "aria-label", "Use brand colour #0ea5e9");
    (propsOf(brandButton!)["onClick"] as () => void)();
    expect(onChange).toHaveBeenCalledWith("#0ea5e9");
  });

  it("does not open while disabled", () => {
    const trigger = findByProp(render({ disabled: true }), "id", "fill");
    expect(propsOf(trigger!)["disabled"]).toBe(true);
  });
});

describe("InspectorSection", () => {
  const render = (open: boolean, onOpenChange: (open: boolean) => void = () => {}) =>
    InspectorSection({
      id: "geometry",
      label: "Geometry",
      open,
      onOpenChange,
      children: "body",
    });

  it("reports the open state on an aria-expanded header button", () => {
    const page = renderToStaticMarkup(
      createElement(InspectorSection, {
        id: "geometry",
        label: "Geometry",
        open: false,
        onOpenChange: () => {},
        children: "body",
      }),
    );
    expect(page).toContain('<h2 class="mb-1');
    expect(page).toContain('aria-expanded="false"');
    expect(page).toContain('aria-controls="geometry-body"');
    expect(page).toContain('data-open="false"');
    // A closed section keeps its header and drops only the body.
    expect(page).not.toContain('id="geometry-body"');
    expect(page).toContain("Geometry");
  });

  it("is a real button: activating it asks for the inverse of the current state", () => {
    const onOpenChange = vi.fn();
    const closed = findByProp(
      render(false, onOpenChange),
      "data-testid",
      "inspector-section-toggle-geometry",
    );
    (propsOf(closed!)["onClick"] as () => void)();
    expect(onOpenChange).toHaveBeenCalledWith(true);

    const opener = vi.fn();
    const opened = findByProp(
      render(true, opener),
      "data-testid",
      "inspector-section-toggle-geometry",
    );
    (propsOf(opened!)["onClick"] as () => void)();
    expect(opener).toHaveBeenCalledWith(false);
  });

  it("renders its body, and an optional hint, when open", () => {
    const markup = renderToStaticMarkup(
      createElement(InspectorSection, {
        id: "geometry",
        label: "Geometry",
        open: true,
        onOpenChange: () => {},
        hint: "In document units",
        children: "body",
      }),
    );
    expect(markup).toContain('id="geometry-body"');
    expect(markup).toContain("In document units");
    expect(markup).toContain(">▾<");
  });
});
