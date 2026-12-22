#!/bin/zsh
set -euo pipefail
set -a
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="${WORKBENCH_DISPATCH_ENV:-$HOME/.config/workbench-worker-dispatch/workbench-dispatch.env}"
[ -f "$ENV_FILE" ] && source "$ENV_FILE"
set +a
exec node "$SCRIPT_DIR/../../dist/workbench-cli.mjs" "$@"
