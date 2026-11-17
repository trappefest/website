#!/usr/bin/env bash
set -euo pipefail
trial_dir="$(cd "$(dirname "$0")" && pwd)"
active_profile="$(cat "$trial_dir/.data/active-profile" 2>/dev/null || true)"
if [[ "$active_profile" == booth-ma-lan ]]; then
  exec bash "$trial_dir/start-lan.sh"
fi
exec bash "$trial_dir/start-local.sh"
