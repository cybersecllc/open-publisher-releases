#!/usr/bin/env bash
#
# Fail-closed `.opub` association check for a Linux `.deb` (or an extracted `.AppImage` tree)
# (issue #167).
#
# Linux registers a file association in two files inside the package:
#
#   usr/share/applications/open-publisher.desktop  -> MimeType=...application/x-opub;
#   usr/share/mime/packages/*.xml                  -> <mime-type type="application/x-opub">
#                                                     <glob pattern="*.opub"/>
#
# Tauri's Linux bundler generates only the first one from `bundle.fileAssociations`; it writes no
# shared-mime-info XML. The second is shipped explicitly by `bundle.linux.deb.files` and
# `bundle.linux.appimage.files` in tauri.linux.conf.json, which map
# src-tauri/mime/application-x-opub.xml to /usr/share/mime/packages/application-x-opub.xml.
# A run of this check against the real package found that gap (PR #457), so both halves are
# asserted, not assumed.
#
# A package that dropped the declaration still installs and still launches; it just never
# offers open-publisher for a `.opub` file. Same shape as `check-msi-association.ps1`: read
# what the package actually contains and fail when the association is absent, rather than
# trusting that the config that produced it was right.
#
# Usage: check-deb-association.sh <package.deb>
#        check-deb-association.sh <extracted-appimage-dir>
#
# Exit codes: 0 association present; 1 missing (no package, no desktop entry, no MIME
# registration); 2 usage error.
#
# This runs against a real package on the self-hosted rig lane (`.github/workflows/
# desktop-platform-bundles.yml`, job "Bundle (Linux x64)"): that runner is a root Ubuntu 24.04
# container that apt-installs the GTK/WebKit headers, so `cargo tauri build` produces a genuine
# .deb and .AppImage and this script reads them back. Every branch still fails closed, so an
# unreadable package is a red step, never a silent pass.

set -euo pipefail

target="${1:-}"
if [ -z "$target" ]; then
  echo "usage: $0 <package.deb|extracted-appimage-dir>" >&2
  exit 2
fi

if [ ! -e "$target" ]; then
  echo "error: $target does not exist" >&2
  exit 1
fi

workdir="$(mktemp -d "${TMPDIR:-/tmp}/opub-deb-check.XXXXXX")"
cleanup() { rm -rf "$workdir"; }
trap cleanup EXIT

root="$target"
if [ -f "$target" ]; then
  case "$target" in
    *.deb)
      if ! command -v dpkg-deb >/dev/null 2>&1; then
        echo "error: dpkg-deb is not available; cannot read $target" >&2
        exit 1
      fi
      echo "deb association: extracting $target"
      dpkg-deb --extract "$target" "$workdir/root"
      root="$workdir/root"
      ;;
    *)
      echo "error: $target is not a .deb; pass a .deb or an extracted .AppImage tree" >&2
      exit 1
      ;;
  esac
fi

applications="$root/usr/share/applications"
if [ ! -d "$applications" ]; then
  echo "error: no $applications - the package carries no desktop entry, so no application" >&2
  echo "       can be chosen for a .opub file" >&2
  exit 1
fi

desktop_entries="$(find "$applications" -maxdepth 1 -name '*.desktop' -print)"
if [ -z "$desktop_entries" ]; then
  echo "error: $applications holds no .desktop file" >&2
  exit 1
fi

found_mime=""
for entry in $desktop_entries; do
  echo "deb association: desktop entry $entry"
  if ! grep -q '^Exec=' "$entry"; then
    echo "error: $entry has no Exec= line" >&2
    exit 1
  fi
  if grep -q '^MimeType=.*application/x-opub' "$entry"; then
    found_mime="$entry"
  fi
done

if [ -z "$found_mime" ]; then
  echo "error: no desktop entry declares MimeType application/x-opub (bundle.fileAssociations" >&2
  echo "       did not reach the desktop entry)" >&2
  exit 1
fi

mime_dir="$root/usr/share/mime/packages"
mime_files=""
if [ -d "$mime_dir" ]; then
  mime_files="$(find "$mime_dir" -maxdepth 1 -name '*.xml' -print)"
fi

if [ -z "$mime_files" ]; then
  echo "error: no MIME XML under $mime_dir - the application/x-opub type is not registered," >&2
  echo "       so nothing associates a .opub file with it" >&2
  exit 1
fi

found_glob=""
for xml in $mime_files; do
  if grep -q 'mime-type type="application/x-opub"' "$xml" && grep -q '\*\.opub' "$xml"; then
    found_glob="$xml"
  fi
done

if [ -z "$found_glob" ]; then
  echo "error: no MIME XML declares application/x-opub with a *.opub glob" >&2
  exit 1
fi

echo "deb association: $found_mime"
echo "deb association: $found_glob"
echo "deb association: the package registers .opub as application/x-opub"
