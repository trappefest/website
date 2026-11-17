#!/usr/bin/env bash
set -euo pipefail
# Stop only the two named trial VMs, preserving both data volumes.
for profile in booth-ma-lan booth-ma; do
  if colima status "$profile" >/dev/null 2>&1; then
    colima stop "$profile"
  fi
done
