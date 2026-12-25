import type { Document, Paragraph, TextFrameObject } from "@opub/core";
import type { FontRegistry } from "@opub/templates";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { frameTextEditSession, useDocumentStore } from "../state/documentStore.js";
import { TableCellOverlay } from "./TableCellOverlay.js";
import {
  buildCaretModel,
  buildUpdateTextCommand,
  caretPointAtOffset,
  caretToTextOffset,
  decorationPaints,
  frameLayoutFor,
  layoutDraftStory,
  moveSelection,
  reconcileParagraphs,
  registryAdvance,
  runPaint,
  selectionBounds,
  selectionRects,
  startCursorForFrame,
  storyText,
  TYPING_COALESCE_WINDOW_MS,
  setActiveTextEditBridge,
  type CaretMoveKey,
  type CaretSelection,
  type ParagraphIdFactory,
  type TextCaret,
} from "./textEdit.js";

/**
 * Canvas text editing overlay (issue #28).
 *
 * The edited frame's glyphs are hidden by the canvas (`PageCanvas.editingObjectId`) and re-painted
 * here from the *same* `LayoutResult` contract: every `<text>` is placed at the run's own `x` and
 * the line's `baselineY`, at the run's `fontSizePt`, filled with the run's resolved `color` and
 * followed by the line's engine-authored underline/strikethrough segments (#181) — the same paint
 * the canvas applies. A subtle outline marks the frame's bounds, since entering a session hides the
 * selection chrome. Nothing is measured with CSS, `measureText` or `getBoundingClientRect` on text;
 * the caret and selection rectangles are derived arithmetically from the layout by `textEdit.ts`.
 *
 * Input is a transparent `<textarea>` laid over the frame. It gives the browser's own arrow keys,
 * Home/End, shift-selection, dragging, typing, backspace/delete and Enter-for-a-new-paragraph for
 * free; this component only mirrors the resulting text back into the story and draws the caret.
 *
 * Edits are committed as typed `UpdateText` commands through the store's engine, debounced inside
 * the command engine's coalescing window — so undo collapses a typing burst into one step, and a
 * keystroke re-lays out only the edited story (`layoutStoryInFrame`), never the whole document.
 */
export interface TextEditingOverlayProps {
  readonly document: Document;
  readonly pageIndex: number;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly registry: FontRegistry;
}

/** Random-ish paragraph ids for paragraphs created by Enter. */
function newParagraphId(index: number, text: string): string {
  const suffix = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2, 10);
  return `p_${index}_${suffix}_${text.length.toString(36)}`;
}

export function TextEditingOverlay({
  document,
  pageIndex,
  widthPt,
  heightPt,
  registry,
}: TextEditingOverlayProps) {
  const textEdit = useDocumentStore((state) => frameTextEditSession(state.textEdit));
  // The cell half of the same union (#168): one editing surface, two kinds. A cell session mounts
  // the cell editor below; the frame editor underneath is untouched by it.
  const cellSession = useDocumentStore((state) =>
    state.textEdit !== null && state.textEdit.kind === "tableCell" ? state.textEdit : null,
  );
  if (cellSession !== null) {
    if (cellSession.pageIndex !== pageIndex) return null;
    return (
      <TableCellOverlay
        document={document}
        pageIndex={pageIndex}
        widthPt={widthPt}
        heightPt={heightPt}
        registry={registry}
        session={cellSession}
      />
    );
  }
  if (textEdit === null || textEdit.pageIndex !== pageIndex) return null;

  const page = document.pages[pageIndex];
  const frame = page?.objects.find(
    (object): object is TextFrameObject => object.id === textEdit.frameId && object.type === "text",
  );
  const story = frame === undefined ? undefined : document.stories[frame.storyId];
  if (frame === undefined || story === undefined) return null;

  return (
    <TextEditor
      key={frame.id}
      frame={frame}
      doc={document}
      registry={registry}
      widthPt={widthPt}
      heightPt={heightPt}
      initialCaret={textEdit.caret}
      initialParagraphs={story.paragraphs}
    />
  );
}

interface TextEditorProps {
  readonly frame: TextFrameObject;
  readonly doc: Document;
  readonly registry: FontRegistry;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly initialCaret: TextCaret;
  readonly initialParagraphs: readonly Paragraph[];
}

function TextEditor({
  frame,
  doc,
  registry,
  widthPt,
  heightPt,
  initialCaret,
  initialParagraphs,
}: TextEditorProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const baseRef = useRef<readonly Paragraph[]>(initialParagraphs);
  const idFactoryRef = useRef<ParagraphIdFactory>(newParagraphId);

  const advance = useMemo(() => registryAdvance(registry), [registry]);
  const [value, setValue] = useState(() => storyText(initialParagraphs));
  const [focused, setFocused] = useState(false);
  // Anchor (fixed) and focus (moving) ends, as a textarea models a selection. Keeping the focus
  // separate is what makes repeated Shift+ArrowLeft grow the selection instead of sticking: the
  // bounds alone cannot say which end the next keystroke should move.
  const [caretSelection, setCaretSelection] = useState<CaretSelection>(() => {
    const offset = caretToTextOffset(initialParagraphs, initialCaret);
    return { anchor: offset, focus: offset };
  });
  const selection = selectionBounds(caretSelection);

  // Bumped when the *base* paragraphs change underneath the draft (an external character-format
  // `UpdateText` from the Inspector, #190): `paragraphs` is derived from `baseRef`, so a rebase has
  // to invalidate that memo explicitly.
  const [revision, setRevision] = useState(0);
  const paragraphs = useMemo(
    // `revision` is the base's version: it is in the list so an external UpdateText invalidates
    // this memo even when `value` happens to be unchanged.
    () => reconcileParagraphs(baseRef.current, value.split("\n"), idFactoryRef.current),
    [value, revision],
  );

  // Relayout the *real* document with the draft story swapped in. The chain walk and wrap
  // exclusions are the engine's, so downstream linked frames reflow live while typing and a page
  // obstacle is honoured exactly as it will be once the edit commits.
  const draftLayout = useMemo(
    () => layoutDraftStory(doc, frame.storyId, paragraphs, registry),
    [doc, frame.storyId, paragraphs, registry],
  );
  const frameLayout = useMemo(
    () => (draftLayout === null ? null : frameLayoutFor(draftLayout, frame.id)),
    [draftLayout, frame.id],
  );

  const startCursor = useMemo(
    () =>
      draftLayout === null
        ? { paragraphIndex: 0, charOffset: 0 }
        : startCursorForFrame(doc, frame, draftLayout),
    [doc, draftLayout, frame],
  );

  const model = useMemo(() => {
    const fallbackX = frame.x + (frame.paddingPt?.left ?? 0);
    return frameLayout === null
      ? null
      : buildCaretModel(paragraphs, frameLayout.lines, advance, fallbackX, startCursor);
  }, [advance, frame.paddingPt, frame.x, frameLayout, paragraphs, startCursor]);

  const latestRef = useRef({ paragraphs, value });
  useEffect(() => {
    latestRef.current = { paragraphs, value };
  }, [paragraphs, value]);

  // Adopt an external edit that changed formatting but not text — the Inspector's character panel
  // (#190) issues its own `UpdateText` while this session is open. Rebasing on the store's
  // paragraphs keeps the overlay painting the run formatting the document now holds, and keeps the
  // next flush from writing the pre-format runs back over it. Typing that is still debounced (the
  // store's text lags `value`) is left alone: the local draft is ahead and wins.
  const adoptedRef = useRef<readonly Paragraph[]>(initialParagraphs);
  useEffect(() => {
    const story = doc.stories[frame.storyId];
    if (story === undefined || adoptedRef.current === story.paragraphs) return;
    if (storyText(story.paragraphs) !== value) return;
    adoptedRef.current = story.paragraphs;
    baseRef.current = story.paragraphs;
    setRevision((count) => count + 1);
  }, [doc, frame.storyId, value]);

  // Mirror the selection into view state so the Inspector's character panel targets exactly the
  // characters selected on the canvas (#190). View state only: the document still changes through
  // commands.
  const setTextSelection16 = useDocumentStore((state) => state.setTextSelection16);
  useEffect(() => {
    setTextSelection16({ anchor: selection.start, focus: selection.end });
  }, [selection.start, selection.end, setTextSelection16]);

  const dirtyRef = useRef(false);
  const timerRef = useRef<number | null>(null);

  /** Emits the coalesced `UpdateText` if the draft differs from the store's story. */
  const flush = useCallback(() => {
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    const { paragraphs: draft } = latestRef.current;
    const store = useDocumentStore.getState();
    const story = store.document.stories[frame.storyId];
    if (story === undefined) return;
    if (storyText(story.paragraphs) === storyText(draft)) return;
    store.executeCommand(buildUpdateTextCommand(frame.storyId, draft));
  }, [frame.storyId]);

  const commit = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    flush();
    useDocumentStore.getState().endTextEdit();
  }, [flush]);

  const scheduleFlush = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      flush();
    }, TYPING_COALESCE_WINDOW_MS);
  }, [flush]);

  // Flush anything still pending when the session ends for any reason (page change, unmount).
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      flush();
    },
    [flush],
  );

  /** Puts the caret back in the textarea after an Inspector control took focus for a click (#190). */
  const focusTextarea = useCallback((start16?: number, end16?: number) => {
    const input = inputRef.current;
    if (input === null) return;
    input.focus();
    if (start16 !== undefined && end16 !== undefined) input.setSelectionRange(start16, end16);
  }, []);

  // Hand the Inspector's character panel (#190) its handle on this session: flush pending typing
  // before the panel formats, and give focus + selection back afterwards. Cleared on unmount so a
  // closed session can never be flushed into a stale story.
  useEffect(() => {
    setActiveTextEditBridge({ flush, focus: focusTextarea });
    return () => setActiveTextEditBridge(null);
  }, [flush, focusTextarea]);

  // Focus the field and place the caret where the double-click landed. The press that opened the
  // session still has a pointerup/click to deliver (retargeted to the pasteboard by its capture),
  // so focus is re-asserted once after that gesture; the timer is cleared on unmount, which is what
  // keeps a click-away commit from stealing focus back.
  useEffect(() => {
    const place = () => {
      const input = inputRef.current;
      if (input === null) return;
      const offset = caretToTextOffset(baseRef.current, initialCaret);
      input.focus();
      input.setSelectionRange(offset, offset);
      setCaretSelection({ anchor: offset, focus: offset });
    };
    place();
    const timer = window.setTimeout(place, 0);
    return () => window.clearTimeout(timer);
  }, [initialCaret]);

  // A press outside the editing surface commits, exactly like Escape.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      // A press that starts another frame's session is not a click-away: by the time this listener
      // runs the store already points at the new frame, and ending the session here would cancel it.
      const session = frameTextEditSession(useDocumentStore.getState().textEdit);
      if (session === null || session.frameId !== frame.id) return;
      const root = rootRef.current;
      const target = event.target;
      if (root !== null && target instanceof Node && root.contains(target)) return;
      // A press on the Inspector's character controls (#190) is not a click-away: those buttons
      // format this selection, so the session — and the focus they hand back — must survive it.
      if (target instanceof Element && target.closest('[data-opub-keep-text-edit="true"]') !== null)
        return;
      commit();
    };
    window.document.addEventListener("pointerdown", onPointerDown, true);
    return () => window.document.removeEventListener("pointerdown", onPointerDown, true);
  }, [commit, frame.id]);

  /**
   * The textarea's browser selection is authoritative for *values*, but arrow/Home/End moves are
   * computed from the caret model: the invisible textarea wraps in its own default font, so its
   * native line semantics would not match the painted lines. `selectionDirection` tells us which
   * end the user is dragging, which is the anchor/focus pair the key handler needs back.
   */
  const readSelection = (input: HTMLTextAreaElement) => {
    const start = input.selectionStart;
    const end = input.selectionEnd;
    const backwards = input.selectionDirection === "backward";
    setCaretSelection(
      start === end
        ? { anchor: start, focus: start }
        : backwards
          ? { anchor: end, focus: start }
          : { anchor: start, focus: end },
    );
  };

  /** Applies one caret key, keeping the anchor fixed while Shift is held. */
  const applyKey = (key: CaretMoveKey, extend: boolean) => {
    const input = inputRef.current;
    if (input === null || model === null) return;
    const next = moveSelection(model, paragraphs, caretSelection, key, extend);
    const bounds = selectionBounds(next);
    input.setSelectionRange(
      bounds.start,
      bounds.end,
      next.focus < next.anchor ? "backward" : "forward",
    );
    setCaretSelection(next);
  };

  const CARET_KEYS: Record<string, CaretMoveKey | undefined> = {
    ArrowLeft: "left",
    ArrowRight: "right",
    ArrowUp: "up",
    ArrowDown: "down",
    Home: "home",
    End: "end",
  };

  const caret =
    selection.start === selection.end && model !== null
      ? caretPointAtOffset(model, selection.end)
      : null;
  const rects = model === null ? [] : selectionRects(model, selection.start, selection.end);
  const caretWidth = caret === null ? 0 : Math.max(1, caret.fontSizePt / 16);

  return (
    <div
      ref={rootRef}
      data-testid="text-edit-overlay"
      data-frame-id={frame.id}
      style={{ position: "absolute", inset: 0, pointerEvents: "none", zIndex: 20 }}
    >
      <style>{`
        @keyframes opub-caret-blink { 0%, 49% { opacity: 1 } 50%, 100% { opacity: 0 } }
        [data-testid="text-edit-input"]::selection { background: transparent; }
      `}</style>

      <svg
        aria-hidden="true"
        data-testid="text-edit-paint"
        width={widthPt}
        height={heightPt}
        viewBox={`0 0 ${widthPt} ${heightPt}`}
        style={{ position: "absolute", inset: 0, overflow: "visible", pointerEvents: "none" }}
      >
        {/*
          The edited frame's bounds, drawn here because entering a session hides the canvas's own
          selection chrome (issue #181). `pointerEvents="none"` keeps it from swallowing the
          presses the hit-test and the textarea below need.
        */}
        <rect
          data-testid="text-edit-frame-outline"
          x={frame.x}
          y={frame.y}
          width={frame.width}
          height={frame.height}
          fill="none"
          stroke="#6366f1"
          strokeOpacity={0.55}
          strokeWidth={1}
          pointerEvents="none"
        />
        {frameLayout?.lines.map((line, lineIndex) => (
          <g key={`line-${lineIndex}`}>
            {line.runs.map((run, runIndex) => (
              <text
                key={`run-${runIndex}`}
                x={run.x}
                y={line.baselineY}
                fontFamily={run.resolvedFace.family}
                fontWeight={run.resolvedFace.weight}
                fontStyle={run.resolvedFace.style}
                fontSize={run.fontSizePt}
                // The engine resolved each run's colour onto `LayoutRun` (#181); paint that, never
                // a hardcoded fill, or white-on-dark banners go near-black while typing.
                fill={runPaint(run).fill}
                xmlSpace="preserve"
              >
                {run.text}
              </text>
            ))}
            {/* Same geometry contract as `PageCanvas`: stroke the engine's merged segments. */}
            {decorationPaints(line).map((decoration, decorationIndex) => (
              <line
                key={`decoration-${decorationIndex}`}
                data-testid="text-edit-decoration"
                data-decoration-kind={decoration.kind}
                x1={decoration.x1}
                x2={decoration.x2}
                y1={decoration.y}
                y2={decoration.y}
                stroke={decoration.stroke}
                strokeWidth={decoration.strokeWidthPt}
                pointerEvents="none"
              />
            ))}
          </g>
        ))}
        {rects.map((rect, index) => (
          <rect
            key={`sel-${index}`}
            data-testid="text-selection-rect"
            x={rect.x}
            y={rect.y}
            width={rect.widthPt}
            height={rect.heightPt}
            fill="#6366f1"
            fillOpacity={0.28}
            pointerEvents="none"
          />
        ))}
        {caret !== null && (
          <rect
            data-testid="text-caret"
            data-blinking={focused ? "true" : "false"}
            x={caret.x}
            y={caret.y}
            width={caretWidth}
            height={caret.heightPt}
            fill="#111827"
            pointerEvents="none"
            style={{
              animation: focused ? "opub-caret-blink 1s steps(1, end) infinite" : "none",
            }}
          />
        )}
      </svg>

      <textarea
        ref={inputRef}
        data-testid="text-edit-input"
        aria-label="Edit text"
        value={value}
        spellCheck={false}
        wrap="soft"
        onChange={(event) => {
          setValue(event.target.value);
          dirtyRef.current = true;
          readSelection(event.target);
          scheduleFlush();
        }}
        onSelect={(event) => readSelection(event.currentTarget)}
        onKeyUp={(event) => readSelection(event.currentTarget)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            commit();
            return;
          }
          const move = CARET_KEYS[event.key];
          if (move === undefined || model === null) return;
          // Alt/Ctrl/Meta combinations belong to the shell (word jumps, undo); only plain and
          // Shift-arrow movement is ours.
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          event.preventDefault();
          applyKey(move, event.shiftKey);
        }}
        style={{
          position: "absolute",
          left: frame.x,
          top: frame.y,
          width: frame.width,
          height: frame.height,
          margin: 0,
          padding: 0,
          border: "none",
          outline: "none",
          resize: "none",
          overflow: "hidden",
          background: "transparent",
          color: "transparent",
          caretColor: "transparent",
          whiteSpace: "pre-wrap",
          pointerEvents: "auto",
          zIndex: 1,
        }}
      />
    </div>
  );
}
