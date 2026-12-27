#!/usr/bin/env bash
set -euo pipefail
DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1
REPO_ROOT="$(cd -- "$(dirname -- "$0")/.." && pwd -P)"
run() { if [[ "$DRY_RUN" -eq 1 ]]; then printf "[dry-run] %s\n" "$*"; else "$@"; fi; }
run bash -c "cd \"$REPO_ROOT\" && npm ci --silent && npm run build"
echo "skilljack-mcp bootstrap complete."
