#!/usr/bin/env bash
set -euo pipefail
DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1
REPO_ROOT="$(cd -- "$(dirname -- "$0")/.." && pwd -P)"
run_in_dir() { local d="$1"; shift; if [[ "$DRY_RUN" -eq 1 ]]; then printf "[dry-run] (cd %q && %s)\n" "$d" "$*"; else (cd "$d" && "$@"); fi; }
run_in_dir "$REPO_ROOT" npm ci --silent
run_in_dir "$REPO_ROOT" npm run build
echo "skilljack-mcp bootstrap complete."
