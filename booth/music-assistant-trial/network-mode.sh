#!/usr/bin/env bash
# Review NETWORK-CHANGE.md before first use.
set -euo pipefail
trial_dir="$(cd "$(dirname "$0")" && pwd)"
case "${1:-}" in
  bridged)
    # The original VM must be stopped so the web ports and player identity do not conflict.
    colima stop booth-ma
    exec bash "$trial_dir/start-lan.sh"
    ;;
  local)
    if colima status booth-ma-lan >/dev/null 2>&1; then
      colima stop booth-ma-lan
    fi
    printf '%s\n' booth-ma > "$trial_dir/.data/active-profile"
    exec bash "$trial_dir/start-local.sh"
    ;;
  *) printf 'Usage: bash network-mode.sh bridged|local\n' >&2; exit 2 ;;
esac
