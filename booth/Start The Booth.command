#!/bin/bash
# Double-click in Finder to start The Booth. No internet needed.
# It keeps the Mac awake, opens Spotify, and opens the Booth page in your browser.
# Keep this window open all night: closing it stops The Booth.

cd "$(dirname "$0")" || exit 1
PORT="${PORT:-4317}"
URL="http://127.0.0.1:$PORT/booth/"

# A double-clicked file may not see the usual shell setup, so look for Node.
export PATH="$PWD/.runtime/node_modules/.bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  export NVM_DIR="$HOME/.nvm"
  [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js was not found, so The Booth cannot start."
  echo "Install Node.js (nodejs.org) while you still have internet, then try again."
  read -r -p "Press Return to close."
  exit 1
fi

if curl -fs -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/api/bootstrap"; then
  echo "The Booth is already running. Opening it."
  open "$URL"
  exit 0
fi

[ -d /Applications/Spotify.app ] && open -g -a Spotify

# Open the page as soon as the service answers.
(
  for _ in $(seq 1 40); do
    if curl -fs -o /dev/null --max-time 1 "http://127.0.0.1:$PORT/api/bootstrap"; then open "$URL"; exit 0; fi
    sleep 0.5
  done
  echo "The Booth did not start. Read the message above."
) &

echo "Starting The Booth. Keep this window open; closing it stops the music."
echo
# caffeinate stops the Mac sleeping (display included) for as long as The Booth runs.
caffeinate -dims -w $$ &
PORT="$PORT" exec node server.mjs
