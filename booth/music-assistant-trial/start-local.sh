#!/usr/bin/env bash
set -euo pipefail

trial_dir="$(cd "$(dirname "$0")" && pwd)"
audio_dir="$(cd "$trial_dir/../.data/audio" && pwd)"
profile=booth-ma
context=colima-booth-ma
container=booth-music-assistant
image=ghcr.io/music-assistant/server:2.10.12

colima start "$profile" --activate=false --cpu 2 --memory 4 --disk 30 \
  --runtime docker --vm-type vz --ssh-config=false --mount "$audio_dir"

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
    --network host \
    --env LOG_LEVEL=info \
    --mount type=volume,source=booth-ma-data,target=/data \
    --mount "type=bind,source=$audio_dir,target=/media,readonly" \
    "$image"
fi

printf '\nMusic Assistant trial: http://127.0.0.1:8095\n'
printf 'The Booth remains at http://127.0.0.1:4317/booth/\n'
