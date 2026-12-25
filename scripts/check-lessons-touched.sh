#!/bin/bash
# Gate check: did this milestone record what it taught?
#
# Usage: ./scripts/check-lessons-touched.sh [base-ref]      (default: origin/main)
#
# A milestone gate is not complete until docs/LESSONS.md either changed or an explicit "nothing new"
# note was added to it on this branch. This turns "update the lessons" from a checkbox nobody reads
# into a command that exits non-zero.
set -euo pipefail

BASE="${1:-origin/main}"

if ! git rev-parse --verify --quiet "$BASE" >/dev/null; then
  echo "FAIL: base ref '$BASE' not found — fetch it first (git fetch origin)" >&2
  exit 1
fi

if git diff --quiet "$BASE"...HEAD -- docs/LESSONS.md; then
  echo "FAIL: docs/LESSONS.md is unchanged since $BASE."
  echo "A gate must record what the milestone taught. Add a rule with its evidence, or add:"
  echo "  ## <milestone> — nothing new"
  exit 1
fi

echo "OK: docs/LESSONS.md changed since $BASE"
git --no-pager diff --stat "$BASE"...HEAD -- docs/LESSONS.md
