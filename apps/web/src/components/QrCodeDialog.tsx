import { sha256Hex, type AssetEntry } from "@opub/core";
import { useEffect, useMemo, useState } from "react";

import { useAssetStore } from "../io/assetStore.js";
import {
  DEFAULT_QR_BACKGROUND,
  DEFAULT_QR_FOREGROUND,
  QR_SVG_MIME,
  qrSvg,
  qrSvgBytes,
} from "../lib/qrSvg.js";
import { createObjectCommand } from "../selection/objectActions.js";
import { useDocumentStore } from "../state/documentStore.js";
import { newObjectId } from "../state/newDocument.js";

/**
 * Insert → QR Code… (issue #206).
 *
 * The dialog owns only the form. Encoding is `../lib/qrSvg.ts` (pure, offline, deterministic), and
 * the insert is one typed `CreateObject` command carrying the `AssetEntry`, so the frame and the
 * asset declaration land in the same undo step. The bytes go into the asset side-car exactly like
 * a picked SVG, and both `PageCanvas` and `@opub/pdf` already paint that asset as vector geometry —
 * the QR code is not a rasterised image.
 */

/** The square the inserted frame gets, in points. A QR stays scannable at poster sizes. */
const QR_FRAME_SIZE_PT = 240;

/** The two backgrounds the spec offers; `#ffffff` keeps a symbol readable on dark pages. */
const BACKGROUNDS = ["transparent", "#ffffff"] as const;

export interface QrCodeDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function QrCodeDialog({ open, onClose }: QrCodeDialogProps) {
  const [content, setContent] = useState("https://example.org");
  const [foreground, setForeground] = useState(DEFAULT_QR_FOREGROUND);
  const [background, setBackground] = useState<string>(DEFAULT_QR_BACKGROUND);
  const [insertError, setInsertError] = useState<string | null>(null);

  // A fresh open starts from the documented defaults; a half-typed URL is not carried over.
  useEffect(() => {
    if (!open) return;
    setContent("https://example.org");
    setForeground(DEFAULT_QR_FOREGROUND);
    setBackground(DEFAULT_QR_BACKGROUND);
    setInsertError(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  // Every hook in this component must run on every render, including while the dialog is closed:
  // an early `return` placed above `useMemo` made React throw "Rendered more hooks than during the
  // previous render" the first time the dialog opened, and the dialog never mounted (#206). The
  // guard therefore sits *after* the last hook, so only the JSX is skipped while closed.
  const empty = content.trim().length === 0;
  const preview = useMemo(() => {
    if (empty) return { svg: null, error: null as string | null };
    try {
      return {
        svg: qrSvg(content, { foreground, background, errorCorrection: "M" }),
        error: null as string | null,
      };
    } catch (error) {
      return { svg: null, error: errorMessage(error) };
    }
  }, [content, foreground, background, empty]);

  if (!open) return null;

  const insert = (): void => {
    if (preview.svg === null || empty) return;
    setInsertError(null);
    try {
      const bytes = qrSvgBytes(content, { foreground, background, errorCorrection: "M" });
      const sha256 = sha256Hex(bytes);
      const asset: AssetEntry = {
        id: `asset_${sha256.slice(0, 16)}`,
        filename: "qr-code.svg",
        mimeType: QR_SVG_MIME as AssetEntry["mimeType"],
        sha256,
      };
      useAssetStore.getState().setAsset(asset.id, bytes);

      const state = useDocumentStore.getState();
      const page = state.document.pages[state.activePageIndex];
      if (page === undefined) return;
      const id = newObjectId("image");
      state.executeCommand(
        createObjectCommand({
          pageId: page.id,
          id,
          kind: "image",
          pageSetup: state.document.pageSetup,
          width: QR_FRAME_SIZE_PT,
          height: QR_FRAME_SIZE_PT,
          assetId: asset.id,
          asset,
        }),
      );
      state.setSelection([id]);
      onClose();
    } catch (error) {
      setInsertError(errorMessage(error));
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        data-testid="qr-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="qr-dialog-title"
        className="w-full max-w-md rounded-lg border border-neutral-700 bg-neutral-800 p-5 text-sm whitespace-normal text-neutral-200 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-baseline justify-between">
          <h2 id="qr-dialog-title" className="text-base font-semibold">
            Insert QR Code
          </h2>
          <span className="text-xs text-neutral-400">Offline · vector SVG</span>
        </div>

        <div className="space-y-4">
          <label className="block">
            <span className="mb-1 block text-xs text-neutral-400">Content</span>
            <textarea
              data-testid="qr-content"
              aria-label="QR code content"
              rows={2}
              value={content}
              onChange={(event) => setContent(event.target.value)}
              placeholder="https://example.org, plain text, mailto:… or tel:…"
              className="w-full resize-none rounded border border-neutral-600 bg-neutral-900 px-2 py-1 font-mono text-xs"
            />
          </label>

          <div className="flex gap-3">
            <label className="flex-1">
              <span className="mb-1 block text-xs text-neutral-400">Foreground</span>
              <input
                data-testid="qr-foreground"
                aria-label="QR foreground color"
                value={foreground}
                spellCheck={false}
                onChange={(event) => setForeground(event.target.value)}
                className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1 font-mono text-xs"
              />
            </label>
            <label className="flex-1">
              <span className="mb-1 block text-xs text-neutral-400">Background</span>
              <select
                data-testid="qr-background"
                aria-label="QR background color"
                value={background}
                onChange={(event) => setBackground(event.target.value)}
                className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-xs"
              >
                {BACKGROUNDS.map((value) => (
                  <option key={value} value={value}>
                    {value === "transparent" ? "Transparent" : "White"}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex items-start gap-3">
            <div
              data-testid="qr-preview"
              aria-label="QR code preview"
              className="flex h-32 w-32 shrink-0 items-center justify-center rounded border border-neutral-600 bg-neutral-900"
            >
              {preview.svg === null ? (
                <span className="text-[11px] text-neutral-400">
                  {empty ? "Enter content" : "No preview"}
                </span>
              ) : (
                <div
                  data-testid="qr-preview-svg"
                  className="h-28 w-28"
                  // `qrSvg` only ever emits viewBox/rect/fill from a colour allowlist; content is
                  // encoded as module geometry, never interpolated into markup.
                  dangerouslySetInnerHTML={{ __html: preview.svg }}
                />
              )}
            </div>
            <p className="text-xs text-neutral-400">
              A crisp vector symbol. It stays sharp on the canvas and in exported PDFs, with no
              network requests or third-party service.
            </p>
          </div>

          {preview.error !== null ? (
            <p data-testid="qr-error" role="alert" className="text-xs text-red-400">
              {preview.error}
            </p>
          ) : null}
          {insertError !== null ? (
            <p data-testid="qr-insert-error" role="alert" className="text-xs text-red-400">
              {insertError}
            </p>
          ) : null}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              data-testid="qr-cancel"
              onClick={onClose}
              className="rounded border border-neutral-600 px-3 py-1 text-xs hover:bg-neutral-700"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="qr-insert"
              disabled={empty || preview.svg === null}
              onClick={insert}
              className="rounded bg-brand-600 px-3 py-1 text-xs font-medium text-white hover:bg-brand-700 disabled:opacity-50"
            >
              Insert QR Code
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
