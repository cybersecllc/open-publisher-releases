import { useEffect, useRef, useState } from "react";

import {
  fromPt,
  type Document,
  type GradientFill,
  type ImageFrameObject,
  type PageObject,
  type ShapeObject,
  type TextFrameObject,
} from "@opub/core";

import { deleteSelection, duplicateSelection } from "../editing/editor.js";
import { caretToTextOffset, type TextRange16 } from "../editing/textEdit.js";
import { useDocumentLayout } from "../hooks/useDocumentLayout.js";
import { useAssetStore } from "../io/assetStore.js";
import { readImageAsset } from "../io/imageAsset.js";
import { formatLength } from "../lib/format.js";
import {
  SHADOW_PRESETS,
  presetOfShadow,
  shadowForPreset,
  type ShadowPresetId,
} from "../lib/shadows.js";
import { alignmentCommand, type AlignmentAction } from "../selection/alignment.js";
import { frameChainIds, frameLabel, linkCandidates, nextFrameIdOf } from "../selection/frames.js";
import {
  allLocked,
  groupObjectsCommand,
  setObjectLockedCommand,
  ungroupObjectsCommand,
  zOrderCommand,
} from "../selection/objectActions.js";
import { selectedObjects } from "../selection/objects.js";
import { brandSwatches, useBrandKitStore } from "../state/brandKit.js";
import { frameTextEditSession, useDocumentStore } from "../state/documentStore";
import { AutoFitControl } from "./AutoFitControl.js";
import { AppearanceInspector } from "./AppearanceInspector.js";
import { CharacterFormatSection } from "./CharacterFormatSection.js";
import { GeometryInspector } from "./GeometryInspector.js";
import { ColorPopover } from "./ui/ColorPopover.js";
import { InspectorDisclosure } from "./InspectorDisclosure.js";
import { InspectorRow } from "./InspectorRow.js";
import { InspectorSection } from "./InspectorSection.js";
import {
  inspectorContextFor,
  inspectorHeaderLabel,
  inspectorTabsFor,
  resolveInspectorTab,
} from "./inspectorTabs.js";
import { InspectorTabs } from "./InspectorTabStrip.js";
import { LinkInspector } from "./LinkInspector.js";
import { objectLabel } from "./objectLabels.js";
import { MasterEditInspector } from "./MasterEditInspector.js";
import { PageNumbersSection } from "./PageNumbersSection.js";
import { PageSetupDialog } from "./PageSetupDialog.js";
import { ParagraphFormatSection } from "./ParagraphFormatSection.js";
import { StarInspector } from "./StarInspector.js";
import { StylesPanel } from "./StylesPanel.js";
import { TextFrameLayoutInspector, supportsTextLayout } from "./TextFrameLayoutInspector.js";
import { TextImportControl } from "./TextImportControl.js";
import { TableInspector } from "./TableInspector.js";
import { WrapSection } from "./WrapSection.js";

/** Finds an object by id, descending into groups. */

function findObject(objects: readonly PageObject[], id: string): PageObject | undefined {
  for (const object of objects) {
    if (object.id === id) return object;
    if (object.type === "group") {
      const child = findObject(object.children, id);
      if (child !== undefined) return child;
    }
  }
  return undefined;
}

/**
 * Finds a text frame by id anywhere in the document — the frame a canvas edit session is on may sit
 * on a page that is not the active one (a page switch does not end the session).
 */
function findTextFrame(document: Document, id: string): TextFrameObject | null {
  for (const page of document.pages) {
    const object = findObject(page.objects, id);
    if (object !== undefined && object.type === "text") return object;
  }
  return null;
}

const FIT_LABELS = [
  { value: "contain", label: "Fit" },
  { value: "cover", label: "Fill" },
  { value: "stretch", label: "Stretch" },
] as const;

/** Guards a number input against empty/NaN text without stealing the field from the user. */
function parseNumber(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function clampOffset(value: number): number {
  return Math.max(-1, Math.min(1, value));
}

const FILL_MODES = [
  { value: "none", label: "None" },
  { value: "solid", label: "Solid" },
  { value: "gradient", label: "Gradient" },
] as const;

type FillMode = (typeof FILL_MODES)[number]["value"];

/** The fallback a gradient stop takes when the object has no solid fill to start from. */
const DEFAULT_START_COLOUR = "#94a3b8";

/** Opaque `#rrggbb` for a gradient stop: alpha is the object's `opacity`, not the stop's (#266). */
function opaqueColour(colour: string | null | undefined, fallback = DEFAULT_START_COLOUR): string {
  const value = colour ?? fallback;
  return value.slice(0, 7).toLowerCase();
}

/** White unless the start is already white — then black, so the two stops stay distinguishable. */
function contrastedColour(start: string): string {
  return start === "#ffffff" ? "#000000" : "#ffffff";
}

/** Which fill the object paints with: a gradient wins over the solid colour (#266). */
function fillModeOf(object: ShapeObject | TextFrameObject): FillMode {
  if (object.gradientFill !== null && object.gradientFill !== undefined) return "gradient";
  return object.fillColor === null || object.fillColor === undefined ? "none" : "solid";
}

/** `true` when the object has an interior a fill (solid or gradient) can paint. */
function hasFillArea(object: PageObject): boolean {
  if (object.type === "text") return true;
  return object.type === "shape" && object.shapeKind !== "line" && object.shapeKind !== "arrow";
}

/** `true` when the object carries a drop shadow, i.e. its Shadow group starts expanded (#584). */
function hasShadow(object: ShapeObject | TextFrameObject | ImageFrameObject): boolean {
  return object.shadow !== null && object.shadow !== undefined;
}

/**
 * Soft drop-shadow presets (#223) for the selected shape, text frame or image frame.
 *
 * The four choices come from `lib/shadows.ts` — one table shared with the tests — and every change
 * is one `SetObjectStyle` command, so the canvas repaints from the document and a shadow edit is a
 * single undo step. A document that carries a shadow no preset produced (an import, a future
 * preset) shows a `Custom` entry selected rather than silently relabelling its numbers.
 */
function ShadowInspector({
  object,
  pageId,
}: {
  object: ShapeObject | TextFrameObject | ImageFrameObject;
  pageId: string;
}) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const shadow = object.shadow ?? null;
  const preset = presetOfShadow(shadow);

  const apply = (next: ShadowPresetId) => {
    executeCommand({
      type: "SetObjectStyle",
      pageId,
      objectId: object.id,
      style: { shadow: shadowForPreset(next) },
    });
  };

  return (
    <fieldset data-testid="inspector-shadow" className="flex flex-col gap-1">
      <legend className="text-neutral-400">Shadow</legend>
      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Preset</span>
        <select
          data-testid="shadow-preset"
          aria-label="Shadow preset"
          value={preset ?? ""}
          onChange={(event) => {
            const value = event.target.value;
            if (value !== "") apply(value as ShadowPresetId);
          }}
          className="rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200"
        >
          {preset === null && <option value="">Custom</option>}
          {SHADOW_PRESETS.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
    </fieldset>
  );
}

/**
 * None / Solid / Gradient fill for the selected shape or text frame (#266).
 *
 * Every change goes through `SetObjectStyle` — the one undoable style command — so the canvas and
 * the PDF repaint from the document. Solid edits `fillColor` exactly as before; Gradient writes
 * `gradientFill` and leaves `fillColor` as the start-colour source, so switching back to Solid
 * clears only `gradientFill`. A gradient's stops are opaque `#RRGGBB`: the object's `opacity`
 * supplies the alpha both painters use.
 */
function FillInspector({
  object,
  pageId,
}: {
  object: ShapeObject | TextFrameObject;
  pageId: string;
}) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const mode = fillModeOf(object);
  const gradient = object.gradientFill ?? null;
  // The Brand Kit's saved swatches (#207): the same picker the user reaches from the toolbar also
  // offers their brand colours here, so applying one to the selected object is a single click that
  // issues the ordinary undoable `SetObjectStyle { fillColor }` below.
  const brandColors = useBrandKitStore((kit) => brandSwatches(kit));
  const [solidOpen, setSolidOpen] = useState(false);
  const [startOpen, setStartOpen] = useState(false);
  const [endOpen, setEndOpen] = useState(false);

  // The popovers' open state must die with the control that owns it. The Mode select (or a None
  // click inside the solid picker) unmounts a picker leaving its `open` flag true, and undoing the
  // mode change then remounts the picker already open with its auto-focused hex field — focus is
  // in an input, so Ctrl+Z stops reaching the document's undo handler.
  useEffect(() => {
    if (mode !== "solid") setSolidOpen(false);
    if (mode !== "gradient") {
      setStartOpen(false);
      setEndOpen(false);
    }
  }, [mode]);

  const apply = (style: Record<string, unknown>) => {
    executeCommand({ type: "SetObjectStyle", pageId, objectId: object.id, style });
  };

  const setMode = (next: FillMode) => {
    if (next === mode) return;
    if (next === "none") {
      apply({ fillColor: null, gradientFill: null });
      return;
    }
    if (next === "solid") {
      // A gradient leaves `fillColor` untouched, so keep it; only drop the gradient.
      apply({
        gradientFill: null,
        fillColor: object.fillColor ?? opaqueColour(gradient?.startColor),
      });
      return;
    }
    const start = opaqueColour(object.fillColor ?? gradient?.startColor);
    apply({
      gradientFill: {
        startColor: start,
        endColor: gradient?.endColor ?? contrastedColour(start),
        angleDeg: gradient?.angleDeg ?? 0,
      },
    });
  };

  const setGradient = (field: keyof GradientFill, value: string | number) => {
    if (gradient === null) return;
    apply({ gradientFill: { ...gradient, [field]: value } });
  };

  return (
    <fieldset data-testid="inspector-fill" className="flex flex-col gap-1">
      <legend className="text-neutral-400">Fill</legend>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Mode</span>
        <select
          data-testid="fill-mode"
          aria-label="Fill mode"
          value={mode}
          onChange={(event) => setMode(event.target.value as FillMode)}
          className="rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200"
        >
          {FILL_MODES.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>

      {mode === "solid" && (
        <ColorPopover
          id="fill-solid"
          label="Fill colour"
          // `null` is a real value here — no fill. Showing the fallback swatch (#94a3b8) let the
          // picker disagree with the canvas (parsePaint(null) paints nothing) and left the
          // popover's None toggle never pressed.
          value={
            object.fillColor === null || object.fillColor === undefined
              ? null
              : opaqueColour(object.fillColor)
          }
          onChange={(colour) => apply({ fillColor: colour })}
          open={solidOpen}
          onOpenChange={setSolidOpen}
          testId="fill-solid"
        />
      )}

      {mode === "solid" && brandColors.length > 0 && (
        <div data-testid="fill-brand-swatches" className="flex flex-col gap-1">
          <span className="text-neutral-400">Brand</span>
          <div className="flex flex-wrap gap-1">
            {brandColors.map((color) => (
              <button
                key={color}
                type="button"
                data-testid={`fill-brand-swatch-${color.slice(1).toLowerCase()}`}
                aria-label={`Apply brand colour ${color}`}
                aria-pressed={opaqueColour(object.fillColor) === color}
                title={`Apply brand colour ${color}`}
                onClick={() => apply({ fillColor: color })}
                className="h-5 w-5 rounded border border-neutral-500 aria-pressed:ring-2 aria-pressed:ring-brand-600"
                style={{ backgroundColor: color }}
              />
            ))}
          </div>
        </div>
      )}

      {mode === "gradient" && gradient !== null && (
        <>
          <ColorPopover
            id="gradient-start"
            label="Gradient start colour"
            value={gradient.startColor}
            onChange={(colour) => {
              if (colour !== null) setGradient("startColor", colour);
            }}
            open={startOpen}
            onOpenChange={setStartOpen}
            testId="gradient-start"
          />
          <ColorPopover
            id="gradient-end"
            label="Gradient end colour"
            value={gradient.endColor}
            onChange={(colour) => {
              if (colour !== null) setGradient("endColor", colour);
            }}
            open={endOpen}
            onOpenChange={setEndOpen}
            testId="gradient-end"
          />
          <label className="flex items-center justify-between gap-2">
            <span className="text-neutral-400">Angle</span>
            <input
              data-testid="gradient-angle"
              aria-label="Gradient angle in degrees"
              type="number"
              min={-360}
              max={360}
              step={15}
              value={gradient.angleDeg}
              onChange={(event) => {
                const parsed = parseNumber(event.target.value);
                // Keep the input's value while the user clears it; the schema needs a finite degree.
                if (parsed !== null) setGradient("angleDeg", Math.max(-360, Math.min(360, parsed)));
              }}
              className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums"
            />
          </label>
          <p className="text-[10px] text-neutral-400">0° runs left→right, 90° top→bottom.</p>
        </>
      )}
    </fieldset>
  );
}

/**
 * Crop / fit / scale controls for one selected image frame (issue #50).
 *
 * Every edit is a typed core command (`SetImageFit`, `SetImageCrop`, `ReplaceImageAsset`), so each
 * change lands in the undo history and the canvas re-renders from the document — never from local
 * component state. Crop offsets are normalised `-1..1`; scale is a `cover`-only zoom `>= 1`.
 */
function ImageInspector({ object, pageId }: { object: ImageFrameObject; pageId: string }) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const cropObjectId = useDocumentStore((state) => state.cropObjectId);
  const setCropObject = useDocumentStore((state) => state.setCropObject);
  const setAsset = useAssetStore((state) => state.setAsset);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [replaceError, setReplaceError] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);
  /**
   * Alt text is a draft until blur/Enter (#494). Committing per keystroke would fight the schema's
   * trimming: "A " would come back as "A" and no word break could ever be typed.
   */
  const [altDraft, setAltDraft] = useState(object.altText ?? "");

  useEffect(() => {
    setAltDraft(object.altText ?? "");
  }, [object.id, object.altText]);

  const cropping = cropObjectId === object.id;

  const setFit = (fit: ImageFrameObject["fit"]) => {
    executeCommand({ type: "SetImageFit", pageId, objectId: object.id, fit });
  };

  const setScale = (scale: number) => {
    executeCommand({
      type: "SetImageFit",
      pageId,
      objectId: object.id,
      fit: object.fit,
      scale: Math.max(1, scale),
    });
  };

  const setCrop = (axis: "x" | "y", value: number) => {
    executeCommand({
      type: "SetImageCrop",
      pageId,
      objectId: object.id,
      cropOffsetX: axis === "x" ? clampOffset(value) : object.cropOffsetX,
      cropOffsetY: axis === "y" ? clampOffset(value) : object.cropOffsetY,
    });
  };

  const resetCrop = () => {
    executeCommand({
      type: "SetImageCrop",
      pageId,
      objectId: object.id,
      cropOffsetX: 0,
      cropOffsetY: 0,
    });
  };

  /** Commits the draft as one `SetImageAltText`; blank clears the field instead of storing "". */
  const commitAltText = () => {
    if (altDraft.trim() === (object.altText ?? "")) return;
    executeCommand({
      type: "SetImageAltText",
      pageId,
      objectId: object.id,
      altText: altDraft.trim().length === 0 ? null : altDraft.trim(),
    });
  };

  const replaceImage = async (file: File) => {
    setReplacing(true);
    setReplaceError(null);
    try {
      const { asset, bytes } = await readImageAsset(file);
      setAsset(asset.id, bytes);
      executeCommand({ type: "ReplaceImageAsset", pageId, objectId: object.id, asset });
    } catch (error) {
      setReplaceError(error instanceof Error ? error.message : "Could not read that image");
    } finally {
      setReplacing(false);
      if (fileInput.current !== null) fileInput.current.value = "";
    }
  };

  return (
    <div data-testid="inspector-image" className="flex flex-col gap-2">
      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Fit</span>
        <select
          data-testid="image-fit"
          aria-label="Image fit mode"
          value={object.fit}
          onChange={(event) => setFit(event.target.value as ImageFrameObject["fit"])}
          className="rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200"
        >
          {FIT_LABELS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>

      <label className="flex items-center justify-between gap-2">
        <span className={object.fit === "cover" ? "text-neutral-400" : "text-neutral-400"}>
          Scale
        </span>
        <input
          data-testid="image-scale"
          aria-label="Image scale"
          type="number"
          min={1}
          step={0.1}
          value={object.scale}
          disabled={object.fit !== "cover"}
          title={object.fit === "cover" ? "Zoom the filling image" : "Scale applies to Fill only"}
          onChange={(event) => {
            const parsed = parseNumber(event.target.value);
            if (parsed !== null) setScale(parsed);
          }}
          className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums disabled:opacity-50"
        />
      </label>

      <fieldset className="flex flex-col gap-1">
        <legend className="text-neutral-400">Crop</legend>
        <label className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">X</span>
          <input
            data-testid="image-crop-x"
            aria-label="Crop offset X"
            type="number"
            min={-1}
            max={1}
            step={0.05}
            value={object.cropOffsetX}
            onChange={(event) => {
              const parsed = parseNumber(event.target.value);
              if (parsed !== null) setCrop("x", parsed);
            }}
            className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums"
          />
        </label>
        <label className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Y</span>
          <input
            data-testid="image-crop-y"
            aria-label="Crop offset Y"
            type="number"
            min={-1}
            max={1}
            step={0.05}
            value={object.cropOffsetY}
            onChange={(event) => {
              const parsed = parseNumber(event.target.value);
              if (parsed !== null) setCrop("y", parsed);
            }}
            className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums"
          />
        </label>
        <div className="flex gap-1">
          <button
            type="button"
            data-testid="image-crop-toggle"
            aria-pressed={cropping}
            onClick={() => setCropObject(cropping ? null : object.id)}
            className={`flex-1 rounded border px-1 py-0.5 ${
              cropping
                ? "border-indigo-400 bg-indigo-500/25 text-neutral-100"
                : "border-neutral-600 text-neutral-200 hover:bg-neutral-700"
            }`}
          >
            {cropping ? "Done" : "Crop"}
          </button>
          <button
            type="button"
            data-testid="image-crop-reset"
            onClick={resetCrop}
            className="flex-1 rounded border border-neutral-600 px-1 py-0.5 text-neutral-200 hover:bg-neutral-700"
          >
            Reset crop
          </button>
        </div>
        <p className="text-[10px] text-neutral-400">
          Drag the image to pan; wheel or pinch to zoom. Enter or Escape finishes.
        </p>
      </fieldset>

      <div>
        <button
          type="button"
          data-testid="image-replace"
          disabled={replacing}
          onClick={() => fileInput.current?.click()}
          className="w-full rounded border border-neutral-600 px-1 py-0.5 text-neutral-200 hover:bg-neutral-700 disabled:opacity-50"
        >
          {replacing ? "Replacing…" : "Replace image…"}
        </button>
        <input
          ref={fileInput}
          data-testid="image-replace-input"
          type="file"
          accept="image/png,image/jpeg,image/webp,image/svg+xml"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file !== undefined) void replaceImage(file);
          }}
        />
        {replaceError !== null && (
          <p data-testid="image-replace-error" className="mt-1 text-red-400">
            {replaceError}
          </p>
        )}
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-neutral-400">Alt text</span>
        <input
          data-testid="image-alt-text"
          aria-label="Image alt text"
          type="text"
          maxLength={2000}
          value={altDraft}
          placeholder="Describe the image for screen readers"
          onChange={(event) => setAltDraft(event.target.value)}
          onBlur={commitAltText}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              commitAltText();
              event.currentTarget.blur();
            }
          }}
          className="rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200"
        />
      </label>
      <p className="text-[10px] text-neutral-400">
        Written as the figure&apos;s description in the exported PDF; leave empty to omit it.
      </p>
    </div>
  );
}

/**
 * Linked frames (issue #29): which frame of its chain the selection is, where it flows next, and
 * whether the chain's last frame still has text left over.
 *
 * Every change is a typed `@opub/core` command dispatched through the store's engine —
 * `linkFrames`(`LinkFrames`) and `unlinkFrames`(`UnlinkFrames`) — so undo/redo and the document
 * stay the single source of truth. The picker only lists frames the command will accept
 * (`linkCandidates`): a chain head that is not already in this frame's chain. The overflow badge
 * reads `hasOverflow` off the *last* frame's `FrameLayout`, which is exactly where the layout
 * engine puts it — the frames before it merely stop early.
 *
 * The Auto-fit select (#264) writes `SetObjectStyle { autoFit }`, the same undoable command every
 * other styleable field uses; the layout engine reads the field and does the shrinking, so the
 * canvas and the PDF show the same runs and this panel only reports state, never scales text itself.
 */
function TextFrameInspector({ frame, pageId }: { frame: TextFrameObject; pageId: string }) {
  const document = useDocumentStore((state) => state.document);
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const linkFrames = useDocumentStore((state) => state.linkFrames);
  const unlinkFrames = useDocumentStore((state) => state.unlinkFrames);
  const layout = useDocumentLayout();
  const [target, setTarget] = useState("");

  const chain = frameChainIds(document, frame.id);
  const position = chain.indexOf(frame.id);
  const nextId = nextFrameIdOf(document, frame.id);
  const candidates = linkCandidates(document, frame.id);
  const selectedTarget = candidates.some((candidate) => candidate.id === target)
    ? target
    : (candidates[0]?.id ?? "");

  // #261: the notice checkboxes only make sense on a chain that crosses pages — a same-page
  // continuation has no page to announce. The page is looked up (not assumed to be the active
  // one) so the command is always addressed to the object's real page.
  const framePage = document.pages.find((page) => findObject(page.objects, frame.id) !== undefined);
  const pagesInChain = new Set<number>();
  if (framePage !== undefined) {
    for (const id of chain) {
      const pageIndex = document.pages.findIndex(
        (page) => findObject(page.objects, id) !== undefined,
      );
      if (pageIndex >= 0) pagesInChain.add(pageIndex);
    }
  }
  const crossesPages = chain.length > 1 && pagesInChain.size > 1;

  const setContinued = (field: "showContinuedOn" | "showContinuedFrom", value: boolean) => {
    if (framePage === undefined) return;
    executeCommand({
      type: "SetObjectStyle",
      pageId: framePage.id,
      objectId: frame.id,
      style: { [field]: value },
    });
  };

  const lastFrameId = chain[chain.length - 1];
  const lastFrame =
    layout === null
      ? undefined
      : layout.layout.frames.find((candidate) => candidate.frameId === lastFrameId);
  const overflow =
    lastFrame === undefined
      ? null
      : lastFrame.hasOverflow
        ? "Overflows last frame"
        : "Fits last frame";

  return (
    <InspectorSection id="textFrames" label="Linked frames" testId="inspector-text-frames">
      <dl>
        <InspectorRow
          label="Chain"
          value={`Frame ${position + 1} of ${chain.length}`}
          testId="linked-frames-position"
        />
        <InspectorRow label="Next frame" value={nextId ?? "—"} testId="linked-frames-next" />
        <InspectorRow
          label="Story"
          value={overflow ?? "Measuring…"}
          testId="linked-frames-overflow"
        />
      </dl>

      <AutoFitControl frame={frame} pageId={pageId} />

      <TextImportControl frame={frame} />

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Link to</span>
        <select
          data-testid="linked-frames-picker"
          aria-label="Next frame"
          value={selectedTarget}
          disabled={candidates.length === 0}
          onChange={(event) => setTarget(event.target.value)}
          className="max-w-40 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200 disabled:opacity-50"
        >
          {candidates.length === 0 ? (
            <option value="">No available frame</option>
          ) : (
            candidates.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {frameLabel(document, candidate.id)}
              </option>
            ))
          )}
        </select>
      </label>

      <div className="flex gap-1">
        <button
          type="button"
          data-testid="linked-frames-link"
          disabled={selectedTarget === ""}
          title="Flow this frame's story into the chosen next frame"
          onClick={() => {
            if (selectedTarget !== "") linkFrames(frame.id, selectedTarget);
          }}
          className="flex-1 rounded border border-neutral-600 px-1 py-0.5 text-neutral-200 hover:bg-neutral-700 disabled:opacity-50"
        >
          Link
        </button>
        <button
          type="button"
          data-testid="linked-frames-unlink"
          disabled={nextId === null}
          title="Stop the story flowing into the next frame"
          onClick={() => unlinkFrames(frame.id)}
          className="flex-1 rounded border border-neutral-600 px-1 py-0.5 text-neutral-200 hover:bg-neutral-700 disabled:opacity-50"
        >
          Break link
        </button>
      </div>
      {nextId !== null && (
        <p className="text-[10px] text-neutral-400">
          Break the link before linking this frame onwards again.
        </p>
      )}
      {crossesPages && (
        <div className="mt-2 space-y-1">
          <label className="flex items-center gap-2 text-neutral-300">
            <input
              type="checkbox"
              data-testid="continued-on"
              checked={frame.showContinuedOn === true}
              onChange={(event) => setContinued("showContinuedOn", event.target.checked)}
            />
            Show &lsquo;Continued on&hellip;&rsquo;
          </label>
          <label className="flex items-center gap-2 text-neutral-300">
            <input
              type="checkbox"
              data-testid="continued-from"
              checked={frame.showContinuedFrom === true}
              onChange={(event) => setContinued("showContinuedFrom", event.target.checked)}
            />
            Show &lsquo;Continued from&hellip;&rsquo;
          </label>
          <p className="text-[10px] text-neutral-400">
            Page numbers follow the linked frames when pages are added or reordered.
          </p>
        </div>
      )}
    </InspectorSection>
  );
}

/**
 * Right-hand contextual inspector.
 *
 * With nothing selected it shows document properties. A single selected object shows its type and,
 * for an image frame, the fit/crop/scale controls. Multiple selection keeps the count plus the
 * document section. In master-edit mode (#34) the selection section follows the master instead of
 * the page, so the Layers list and the inspector always describe the same objects. The page-number
 * section sits below the selection and above the document properties: it reports what the active
 * page's master resolves `{{pageNumber}}` / `{{pageCount}}` to, on every page, master-edit or not.
 * The Styles panel (#51) follows it: document-wide named styles with create/rename/apply/delete,
 * each an undoable core command.
 *
 * Every panel is wrapped in `InspectorSection` (#216), a disclosure header that toggles it with
 * click, Enter or Space. That collapse state is UI state only — it lives in `inspectorSections.ts`,
 * never in the `.opub` document — and defaults open, so the sections behave as they always have.
 */
export function Inspector() {
  const doc = useDocumentStore((state) => state.document);
  const unit = doc.displayUnit;
  const pageSetup = doc.pageSetup;
  const selectedObjectIds = useDocumentStore((state) => state.selectedObjectIds);
  const activePageIndex = useDocumentStore((state) => state.activePageIndex);
  const masterEditId = useDocumentStore((state) => state.masterEditId);
  const pageCount = doc.pages.length;
  const page = doc.pages[activePageIndex];
  const activePageId = page?.id;
  // The Document section's Edit… button and the File menu open the same dialog, on the same
  // single store; this is UI state only.
  const [pageSetupOpen, setPageSetupOpen] = useState(false);

  const editingMaster = masterEditId === null ? undefined : doc.masterPages[masterEditId];
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const selected = page === undefined ? [] : selectedObjects(page, selectedObjectIds);
  const primary =
    selectedObjectIds.length === 1
      ? (selected[0] ??
        (page === undefined ? null : (findObject(page.objects, selectedObjectIds[0]!) ?? null)))
      : null;
  const hasSelection = selectedObjectIds.length > 0;
  const locked = allLocked(selected);
  const hasGroup = selected.some((object) => object.type === "group");

  // Paragraph formatting (#191) follows the selected text frame or, while a canvas edit session is
  // open, that frame's caret paragraph even if the selection moved elsewhere.
  const textEdit = useDocumentStore((state) => frameTextEditSession(state.textEdit));
  const editingFrame = textEdit === null ? null : findTextFrame(doc, textEdit.frameId);
  const paragraphFrame = primary !== null && primary.type === "text" ? primary : editingFrame;
  const paragraphIndex =
    textEdit !== null && paragraphFrame !== null && textEdit.frameId === paragraphFrame.id
      ? textEdit.caret.paragraphIndex
      : null;

  /**
   * Character formatting (#190) follows the same frame, and scopes to the open edit session's live
   * selection. The overlay reports that selection into `textSelection16`; until it does, the session's
   * seed caret stands in for a collapsed range, so a click never formats the whole story by accident.
   */
  const textSelection16 = useDocumentStore((state) => state.textSelection16);
  const characterRange = (frame: TextFrameObject): TextRange16 | null => {
    if (textEdit === null || textEdit.frameId !== frame.id) return null;
    if (textSelection16 !== null) {
      return {
        start16: Math.min(textSelection16.anchor, textSelection16.focus),
        end16: Math.max(textSelection16.anchor, textSelection16.focus),
      };
    }
    const story = doc.stories[frame.storyId];
    const offset = story === undefined ? 0 : caretToTextOffset(story.paragraphs, textEdit.caret);
    return { start16: offset, end16: offset };
  };

  /**
   * #584: the tab set follows the selection context, so most of the Inspector is one click away
   * instead of dozens of scrolls down. `activeTab` is UI state only; the resolver falls back to the
   * context's first tab when the previous tab does not exist in this context.
   */
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const context = inspectorContextFor({
    editingMaster: editingMaster !== undefined,
    selectedCount: selectedObjectIds.length,
    hasTextEdit: editingFrame !== null,
    primaryType: primary === null ? null : primary.type,
  });
  const tabs = inspectorTabsFor(context, { hasSelection });
  const activeTabId = resolveInspectorTab(tabs, activeTab);

  /**
   * The object the object panels describe. It is the single selection, or — with no selection and
   * an inline edit open — the frame being edited, which is what keeps its paragraph, character and
   * frame controls reachable (and its header accurate) while the caret is on the canvas.
   */
  const target: PageObject | null = primary ?? editingFrame;
  const targetPage =
    target === null
      ? undefined
      : (doc.pages.find((candidate) => findObject(candidate.objects, target.id) !== undefined) ??
        page);
  const targetPageId = primary !== null ? activePageId : (targetPage?.id ?? activePageId);
  const targetLabel =
    target === null ? null : objectLabel(target, { stories: doc.stories, assets: doc.assets });
  const headerLabel = inspectorHeaderLabel({
    context,
    masterName: editingMaster?.name,
    objectLabel: targetLabel,
    textEditLabel: targetLabel,
    selectedCount: selectedObjectIds.length,
  });

  // A single shape or text frame is the only selection that owns a fill (#266).
  const fillable =
    target !== null && hasFillArea(target) && (target.type === "shape" || target.type === "text")
      ? (target as ShapeObject | TextFrameObject)
      : null;

  const run = (command: ReturnType<typeof zOrderCommand>) => {
    if (command !== null) executeCommand(command);
  };
  const runZOrder = (operation: "front" | "forward" | "backward" | "back") => {
    if (activePageId === undefined) return;
    run(zOrderCommand(activePageId, selectedObjectIds, operation));
  };
  const toggleLocked = () => {
    if (activePageId === undefined) return;
    run(setObjectLockedCommand(activePageId, selectedObjectIds, !locked));
  };
  const group = () => {
    if (activePageId === undefined) return;
    run(groupObjectsCommand(activePageId, selectedObjectIds));
  };
  const ungroup = () => {
    if (activePageId === undefined) return;
    run(ungroupObjectsCommand(activePageId, selected));
  };
  /**
   * One click = one `MoveObjects` command through the store's engine (#202): the geometry comes from
   * the pure `alignment` module, locked objects are already excluded there, and a no-op (already
   * aligned) dispatches nothing, so undo steps match what the user sees change.
   */
  const align = (action: AlignmentAction) => {
    if (activePageId === undefined) return;
    const command = alignmentCommand(activePageId, selected, action, pageSetup, activePageIndex);
    if (command !== null) executeCommand(command);
  };
  const alignButtonClass =
    "rounded border border-neutral-600 px-1 py-0.5 text-neutral-200 hover:bg-neutral-700 disabled:opacity-40";

  /**
   * #584: one panel per context tab. Each panel only renders the groups that can act on the
   * current selection — Page numbers, Styles and Document are reachable only from the empty and
   * master contexts, and the object panels are split by what the user is editing (text content,
   * the frame around it, or the object's style). Link and Shadow start collapsed unless the
   * selected object already carries one, so an unstyled object no longer spends ~150px on controls
   * it is not using.
   */
  const pagePanel = (
    <>
      <InspectorSection id="pageNumbers" label="Page numbers">
        <PageNumbersSection />
      </InspectorSection>

      <InspectorSection id="document" label="Document" testId="inspector-document">
        <dl>
          <InspectorRow
            label="Page"
            value={`${fromPt(pageSetup.widthPt, unit).toFixed(2)} × ${fromPt(pageSetup.heightPt, unit).toFixed(2)} ${unit}`}
            testId="inspector-page-size"
          />
          <InspectorRow
            label="Page"
            value={`${activePageIndex + 1} of ${pageCount}`}
            testId="inspector-page-index"
          />
          <InspectorRow
            label="Margins"
            value={formatLength(pageSetup.margins.top, unit)}
            testId="inspector-margin"
          />
          <InspectorRow
            label="Bleed"
            value={formatLength(pageSetup.bleedPt, unit)}
            testId="inspector-bleed"
          />
          <InspectorRow
            label="Columns"
            value={String(pageSetup.columns.count)}
            testId="inspector-columns"
          />
          <InspectorRow
            label="Gutter"
            value={formatLength(pageSetup.columns.gutterPt, unit)}
            testId="inspector-gutter"
          />
          <InspectorRow label="Facing pages" value={pageSetup.facingPages ? "Yes" : "No"} />
        </dl>
        <button
          type="button"
          data-testid="inspector-page-setup-open"
          onClick={() => setPageSetupOpen(true)}
          className="mt-1 self-start rounded border border-neutral-600 px-2 py-0.5 text-xs hover:bg-neutral-700"
        >
          Edit…
        </button>
      </InspectorSection>
    </>
  );

  const designPanel = (
    <InspectorSection id="styles" label="Styles">
      <StylesPanel />
    </InspectorSection>
  );

  const masterPanel =
    editingMaster === undefined ? null : <MasterEditInspector master={editingMaster} />;

  const textPanel =
    paragraphFrame === null ? null : (
      <>
        <ParagraphFormatSection
          frame={paragraphFrame}
          document={doc}
          paragraphIndex={paragraphIndex}
        />
        <CharacterFormatSection
          frame={paragraphFrame}
          document={doc}
          range={characterRange(paragraphFrame)}
        />
        {primary !== null && supportsTextLayout(primary) && activePageId !== undefined && (
          <TextFrameLayoutInspector
            frame={primary}
            pageId={activePageId}
            locked={locked || primary.locked}
          />
        )}
        {primary !== null && primary.type === "text" && activePageId !== undefined && (
          <TextFrameInspector frame={primary} pageId={activePageId} />
        )}
      </>
    );

  const framePanel =
    target !== null && targetPageId !== undefined ? (
      <>
        <GeometryInspector
          object={target}
          pageId={targetPageId}
          unit={unit}
          locked={locked || target.locked}
          inGroup={targetPage !== undefined && !targetPage.objects.includes(target)}
        />
        {fillable !== null && <FillInspector object={fillable} pageId={targetPageId} />}
        {(target.type === "shape" || target.type === "text" || target.type === "image") && (
          <AppearanceInspector object={target} pageId={targetPageId} locked={target.locked} />
        )}
        {target.type === "text" && (
          <InspectorDisclosure
            key={`shadow-${target.id}-${hasShadow(target)}`}
            label="Shadow"
            testId="inspector-shadow-section"
            toggleTestId="inspector-section-toggle-shadow"
            defaultOpen={hasShadow(target)}
          >
            <ShadowInspector object={target} pageId={targetPageId} />
          </InspectorDisclosure>
        )}
        <InspectorDisclosure
          key={`link-${target.id}-${target.link !== null && target.link !== undefined}`}
          label="Link"
          testId="inspector-link-section"
          toggleTestId="inspector-section-toggle-link"
          defaultOpen={target.link !== null && target.link !== undefined}
        >
          <LinkInspector
            key={target.id}
            document={doc}
            object={target}
            pageId={targetPageId}
            locked={locked || target.locked}
          />
        </InspectorDisclosure>
      </>
    ) : null;

  const stylePanel =
    target !== null && targetPageId !== undefined ? (
      <>
        <GeometryInspector
          object={target}
          pageId={targetPageId}
          unit={unit}
          locked={locked || target.locked}
          inGroup={targetPage !== undefined && !targetPage.objects.includes(target)}
        />
        {fillable !== null && <FillInspector object={fillable} pageId={targetPageId} />}
        {(target.type === "shape" || target.type === "text" || target.type === "image") && (
          <AppearanceInspector object={target} pageId={targetPageId} locked={target.locked} />
        )}
        {(target.type === "shape" || target.type === "image") && (
          <WrapSection object={target} pageId={targetPageId} locked={locked || target.locked} />
        )}
        {(target.type === "shape" || target.type === "text" || target.type === "image") && (
          <InspectorDisclosure
            key={`shadow-${target.id}-${hasShadow(target)}`}
            label="Shadow"
            testId="inspector-shadow-section"
            toggleTestId="inspector-section-toggle-shadow"
            defaultOpen={hasShadow(target)}
          >
            <ShadowInspector object={target} pageId={targetPageId} />
          </InspectorDisclosure>
        )}
        <InspectorDisclosure
          key={`link-${target.id}-${target.link !== null && target.link !== undefined}`}
          label="Link"
          testId="inspector-link-section"
          toggleTestId="inspector-section-toggle-link"
          defaultOpen={target.link !== null && target.link !== undefined}
        >
          <LinkInspector
            key={target.id}
            document={doc}
            object={target}
            pageId={targetPageId}
            locked={locked || target.locked}
          />
        </InspectorDisclosure>
        {target.type === "image" && <ImageInspector object={target} pageId={targetPageId} />}
        {target.type === "shape" && target.shapeKind === "star" && (
          <StarInspector object={target} pageId={targetPageId} />
        )}
      </>
    ) : null;

  const tablePanel =
    target !== null && target.type === "table" && targetPageId !== undefined ? (
      <>
        <GeometryInspector
          object={target}
          pageId={targetPageId}
          unit={unit}
          locked={locked || target.locked}
          inGroup={targetPage !== undefined && !targetPage.objects.includes(target)}
        />
        <TableInspector table={target} pageId={targetPageId} locked={locked || target.locked} />
        <InspectorDisclosure
          key={`link-${target.id}-${target.link !== null && target.link !== undefined}`}
          label="Link"
          testId="inspector-link-section"
          toggleTestId="inspector-section-toggle-link"
          defaultOpen={target.link !== null && target.link !== undefined}
        >
          <LinkInspector
            key={target.id}
            document={doc}
            object={target}
            pageId={targetPageId}
            locked={locked || target.locked}
          />
        </InspectorDisclosure>
      </>
    ) : null;

  const arrangePanel = (
    <InspectorSection id="arrange" label="Arrange" testId="inspector-arrange">
      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          data-testid="arrange-front"
          className="rounded border border-neutral-600 px-2 py-1 text-neutral-200 hover:bg-neutral-700"
          onClick={() => runZOrder("front")}
        >
          Bring to front
        </button>
        <button
          type="button"
          data-testid="arrange-back"
          className="rounded border border-neutral-600 px-2 py-1 text-neutral-200 hover:bg-neutral-700"
          onClick={() => runZOrder("back")}
        >
          Send to back
        </button>
        <button
          type="button"
          data-testid="arrange-forward"
          className="rounded border border-neutral-600 px-2 py-1 text-neutral-200 hover:bg-neutral-700"
          onClick={() => runZOrder("forward")}
        >
          Forward
        </button>
        <button
          type="button"
          data-testid="arrange-backward"
          className="rounded border border-neutral-600 px-2 py-1 text-neutral-200 hover:bg-neutral-700"
          onClick={() => runZOrder("backward")}
        >
          Backward
        </button>
        <button
          type="button"
          data-testid="arrange-lock"
          aria-pressed={locked}
          className="rounded border border-neutral-600 px-2 py-1 text-neutral-200 hover:bg-neutral-700"
          onClick={toggleLocked}
        >
          {locked ? "Unlock" : "Lock"}
        </button>
        <button
          type="button"
          data-testid="arrange-group"
          disabled={selectedObjectIds.length < 2}
          className="rounded border border-neutral-600 px-2 py-1 text-neutral-200 hover:bg-neutral-700 disabled:opacity-40"
          onClick={group}
        >
          Group
        </button>
        <button
          type="button"
          data-testid="arrange-duplicate"
          className="rounded border border-neutral-600 px-2 py-1 text-neutral-200 hover:bg-neutral-700"
          onClick={() => duplicateSelection()}
        >
          Duplicate
        </button>
        <button
          type="button"
          data-testid="arrange-delete"
          className="rounded border border-neutral-600 px-2 py-1 text-neutral-200 hover:bg-neutral-700"
          onClick={() => deleteSelection()}
        >
          Delete
        </button>
        <button
          type="button"
          data-testid="arrange-ungroup"
          disabled={!hasGroup}
          className="rounded border border-neutral-600 px-2 py-1 text-neutral-200 hover:bg-neutral-700 disabled:opacity-40"
          onClick={ungroup}
        >
          Ungroup
        </button>
      </div>

      {/* #202: one click, one undoable MoveObjects command per button. */}
      <div data-testid="inspector-align-distribute" className="mt-2 flex flex-col gap-1">
        <p className="text-neutral-400">Align &amp; distribute</p>
        <div className="grid grid-cols-3 gap-1">
          <button
            type="button"
            data-testid="align-left"
            aria-label="Align left"
            title="Align to the selection's left edge (page margin for one object)"
            className={alignButtonClass}
            onClick={() => align("align-left")}
          >
            Left
          </button>
          <button
            type="button"
            data-testid="align-h-center"
            aria-label="Align horizontal centre"
            title="Align to the selection's horizontal centre (page margin for one object)"
            className={alignButtonClass}
            onClick={() => align("align-h-center")}
          >
            Center
          </button>
          <button
            type="button"
            data-testid="align-right"
            aria-label="Align right"
            title="Align to the selection's right edge (page margin for one object)"
            className={alignButtonClass}
            onClick={() => align("align-right")}
          >
            Right
          </button>
        </div>
        <div className="grid grid-cols-3 gap-1">
          <button
            type="button"
            data-testid="align-top"
            aria-label="Align top"
            title="Align to the selection's top edge (page margin for one object)"
            className={alignButtonClass}
            onClick={() => align("align-top")}
          >
            Top
          </button>
          <button
            type="button"
            data-testid="align-v-middle"
            aria-label="Align vertical middle"
            title="Align to the selection's vertical middle (page margin for one object)"
            className={alignButtonClass}
            onClick={() => align("align-v-middle")}
          >
            Middle
          </button>
          <button
            type="button"
            data-testid="align-bottom"
            aria-label="Align bottom"
            title="Align to the selection's bottom edge (page margin for one object)"
            className={alignButtonClass}
            onClick={() => align("align-bottom")}
          >
            Bottom
          </button>
        </div>
        <div className="grid grid-cols-2 gap-1">
          <button
            type="button"
            data-testid="distribute-h"
            aria-label="Distribute horizontally"
            title="Equal horizontal gaps; the outer two keep their place (3+ objects)"
            disabled={selectedObjectIds.length < 3}
            className={alignButtonClass}
            onClick={() => align("distribute-h")}
          >
            Distribute H
          </button>
          <button
            type="button"
            data-testid="distribute-v"
            aria-label="Distribute vertically"
            title="Equal vertical gaps; the outer two keep their place (3+ objects)"
            disabled={selectedObjectIds.length < 3}
            className={alignButtonClass}
            onClick={() => align("distribute-v")}
          >
            Distribute V
          </button>
        </div>
        <div className="grid grid-cols-2 gap-1">
          <button
            type="button"
            data-testid="center-page-h"
            aria-label="Center horizontally on page"
            title="Centre each object on the page's horizontal trim centre"
            className={alignButtonClass}
            onClick={() => align("center-page-h")}
          >
            Center page H
          </button>
          <button
            type="button"
            data-testid="center-page-v"
            aria-label="Center vertically on page"
            title="Centre each object on the page's vertical trim centre"
            className={alignButtonClass}
            onClick={() => align("center-page-v")}
          >
            Center page V
          </button>
        </div>
      </div>
    </InspectorSection>
  );

  return (
    <aside
      data-testid="inspector"
      data-unit={unit}
      data-master-edit={editingMaster === undefined ? "false" : "true"}
      data-inspector-context={context}
      aria-label="Inspector"
      className="flex w-64 shrink-0 flex-col gap-3 overflow-y-auto border-l border-neutral-700 bg-neutral-800 p-3 text-xs"
    >
      <header data-testid="inspector-header" className="flex flex-col gap-1">
        <p
          data-testid="inspector-object-label"
          title={target === null ? undefined : target.id}
          className={
            target === null
              ? "text-sm font-medium text-neutral-100"
              : "truncate text-sm font-medium text-neutral-100"
          }
        >
          {headerLabel}
          {target !== null && !target.visible ? " (hidden)" : ""}
        </p>
        {hasSelection && (
          <p data-testid="inspector-selection-count" className="text-neutral-300">
            {selectedObjectIds.length} object{selectedObjectIds.length === 1 ? "" : "s"} selected
          </p>
        )}
      </header>

      <InspectorTabs tabs={tabs} activeId={activeTabId} onSelect={setActiveTab} />

      <div
        role="tabpanel"
        id={`inspector-tabpanel-${activeTabId}`}
        aria-labelledby={`inspector-tab-${activeTabId}`}
        data-testid={`inspector-tabpanel-${activeTabId}`}
        className="flex flex-col gap-3"
      >
        {activeTabId === "master" && masterPanel}
        {activeTabId === "page" && pagePanel}
        {activeTabId === "design" && designPanel}
        {activeTabId === "text" && textPanel}
        {activeTabId === "frame" && framePanel}
        {activeTabId === "style" && stylePanel}
        {activeTabId === "table" && tablePanel}
        {activeTabId === "arrange" && arrangePanel}
      </div>

      <PageSetupDialog open={pageSetupOpen} onClose={() => setPageSetupOpen(false)} />
    </aside>
  );
}
