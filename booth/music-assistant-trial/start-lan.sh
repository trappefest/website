#!/usr/bin/env bash
# Approved bridged trial. The original booth-ma VM is retained for rollback.
set -euo pipefail
umask 077
trial_dir="$(cd "$(dirname "$0")" && pwd)"
audio_dir="$(cd "$trial_dir/../.data/audio" && pwd)"
profile=booth-ma-lan
context=colima-booth-ma-lan
container=booth-music-assistant
image=ghcr.io/music-assistant/server:2.10.12
archive="$trial_dir/.data/music-assistant-before-lan.tar"
[[ -s "$archive" ]] || { printf 'Private Music Assistant backup is missing.\n' >&2; exit 1; }

if colima status booth-ma >/dev/null 2>&1; then
  colima stop booth-ma
fi

colima start "$profile" --activate=false --cpu 2 --memory 4 --disk 30 \
  --runtime docker --vm-type vz --ssh-config=false --mount "$audio_dir" \
  --network-address --network-mode=bridged --network-interface=en0 --network-preferred-route

# Fail instead of reporting success if Colima retains a different network mode.
python3 - "$HOME/.colima/$profile/colima.yaml" <<'PY'
import re,sys
s=open(sys.argv[1]).read()
if not re.search(r'^\s+mode:\s+bridged\s*$',s,re.M):
    raise SystemExit('Colima did not apply bridged mode; no playback test can proceed.')
PY

if ! docker --context "$context" image inspect "$image" >/dev/null 2>&1; then
  docker --context "$context" pull "$image"
fi
if ! docker --context "$context" volume inspect booth-ma-data >/dev/null 2>&1; then
  docker --context "$context" volume create booth-ma-data >/dev/null
  if ! docker --context "$context" run --rm -i --network none --entrypoint tar \
      --mount type=volume,source=booth-ma-data,target=/data "$image" -C /data -xf - < "$archive"; then
    # Only this newly created, incompletely imported trial volume is removed.
    docker --context "$context" volume rm booth-ma-data >/dev/null
    exit 1
  fi
fi
# Recreate only the disposable container if the website folder moved. The named
# data volume keeps the Music Assistant account, providers and Spotify pairing.
if docker --context "$context" container inspect "$container" >/dev/null 2>&1; then
  mounted_audio="$(docker --context "$context" inspect --format '{{range .Mounts}}{{if eq .Destination "/media"}}{{.Source}}{{end}}{{end}}' "$container")"
  if [[ "$mounted_audio" != "$audio_dir" ]]; then
    docker --context "$context" stop "$container" >/dev/null
    docker --context "$context" rm "$container" >/dev/null
  fi
fi
if docker --context "$context" container inspect "$container" >/dev/null 2>&1; then
  docker --context "$context" start "$container"
else
  docker --context "$context" run -d --name "$container" --restart=no \
    --network host --env LOG_LEVEL=info \
    --mount type=volume,source=booth-ma-data,target=/data \
    --mount "type=bind,source=$audio_dir,target=/media,readonly" "$image"
fi
printf '%s\n' booth-ma-lan > "$trial_dir/.data/active-profile"
printf '\nBridged trial started. Verify its LAN address and discovery before Spotify pairing.\n'
printf 'Music Assistant: http://127.0.0.1:8095\n'
