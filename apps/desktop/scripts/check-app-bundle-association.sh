#!/usr/bin/env bash
#
# Fail-closed `.opub` document-type check for a built macOS `.app` bundle (issue #167).
#
# The Windows side has `check-msi-association.ps1`, which opens the MSI's own database and
# refuses to pass unless a table registers the `.opub` extension. The macOS equivalent has to
# read the bundled `Info.plist`: `bundle.fileAssociations` in `tauri.conf.json` becomes
# `CFBundleDocumentTypes`, and a bundle that lost that declaration still builds, still mounts
# in a DMG and still launches - it simply never opens a document by double-click.
#
# Usage: check-app-bundle-association.sh <path to .app>
#
# Exit codes: 0 the bundle declares the `.opub` document type; 1 the check failed (missing
# bundle, missing Info.plist, no document type, wrong extension or MIME); 2 usage error.
#
# Unproven on this host: there is no macOS builder in the fleet (see apps/desktop/README.md).
# The script is written to fail closed on every path it cannot read, so a wrong assumption
# produces a red step rather than a green one.

set -euo pipefail

app="${1:-}"
if [ -z "$app" ]; then
  echo "usage: $0 <path to .app>" >&2
  exit 2
fi

if [ ! -d "$app" ]; then
  echo "error: $app is not a directory (expected a built .app bundle)" >&2
  exit 1
fi

plist="$app/Contents/Info.plist"
if [ ! -f "$plist" ]; then
  echo "error: no Info.plist at $plist - the bundle was not produced by the macOS bundler" >&2
  exit 1
fi

if ! command -v plutil >/dev/null 2>&1; then
  echo "error: plutil is not available; this check only runs on macOS" >&2
  exit 1
fi

if ! types="$(plutil -extract CFBundleDocumentTypes json -o - "$plist" 2>/dev/null)"; then
  echo "error: $plist has no CFBundleDocumentTypes - bundle.fileAssociations did not reach the" >&2
  echo "       Info.plist, so a double-clicked .opub file has no application to open it" >&2
  exit 1
fi

if ! printf '%s' "$types" | grep -q '"opub"'; then
  echo "error: CFBundleDocumentTypes does not declare the 'opub' extension:" >&2
  printf '%s\n' "$types" >&2
  exit 1
fi

if ! printf '%s' "$types" | grep -q 'application/x-opub'; then
  echo "error: CFBundleDocumentTypes does not declare MIME type application/x-opub:" >&2
  printf '%s\n' "$types" >&2
  exit 1
fi

bundle_id="$(plutil -extract CFBundleIdentifier raw -o - "$plist" 2>/dev/null || true)"
version="$(plutil -extract CFBundleShortVersionString raw -o - "$plist" 2>/dev/null || true)"
echo "app bundle association: $app"
echo "app bundle association: CFBundleIdentifier=${bundle_id:-<missing>} version=${version:-<missing>}"
echo "app bundle association: CFBundleDocumentTypes declares .opub (application/x-opub)"
