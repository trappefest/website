# Continue The Booth on another computer

Repository: `https://github.com/trappefest/website.git`

Branch: `main`

App directory: `booth/`

Local page: `http://127.0.0.1:4317/booth/`

## Clone and start

Choose a local project directory and clone the repository there. If a checkout
already exists, inspect its status before fetching or updating; preserve local
changes.

```sh
git clone https://github.com/trappefest/website.git
cd website/booth
npm test
npm start
```

Node.js must satisfy `booth/package.json`: **20.19.0 or newer**. The app currently
has no npm dependencies. Open the local page after the service starts. Opening
`index.html` directly or using only a static web server does not start the API.
Stop this service with Ctrl-C.

On macOS, `Start The Booth.command` also starts the service, opens the page and
keeps the computer awake. The Spotify playback bridge uses AppleScript and the
Spotify desktop app, so actual Spotify playback currently requires macOS. Do not
claim that playback works on another OS just because the UI and tests run.

## Current architecture

Read `README.md` and the current source before changing anything. Some historical
trial notes describe a superseded design.

- The active lineup and other named nights share one revision in `.data/lineup.json`.
  Prepare and check each night separately. Live events and pending slots stop
  auto advance. Only explicitly shuffled Spotify sets use native shuffle.
- Booth owns the named DJ sets, their order, track transport, handovers and
  recovery. Preserve the existing custom Booth interface.
- Spotify audio plays in the official Spotify desktop app. `spotify-app.mjs`
  controls it through AppleScript; `decks.mjs` monitors playback. The optional
  `spotify-web.mjs` connection starts online sets without bringing Spotify forward.
- Audio files and the current YouTube deck play through the Booth browser page.
  The existing online/offline behavior is documented in `README.md` and
  implemented in `offline.mjs` and `file-deck.mjs`.
- Spotify Web can read playlist metadata directly when Music Assistant is
  unavailable. Music Assistant is an optional metadata source. Its default
  endpoint is `http://127.0.0.1:8095`.
- `engine.mjs` implements set boundaries, automatic advance, cancellation,
  retry/skip rules and breaks between sets. `server.mjs` provides the API,
  persistence, file serving and the controlling-tab lease.

`INTEGRATION-RESULTS.md` is explicitly superseded. The Music Assistant trial's
results, addresses, active VM and paired-account descriptions are historical
facts about the original Mac, not setup already completed on a new computer.

## What Git does not transfer

The following are deliberately ignored and must stay out of commits:

- `booth/.data/`: lineup, uploaded audio, cached track lists, offline media,
  settings, Spotify login and Music Assistant token.
- `booth/.runtime/` and the trial's `.runtime/`: downloaded tools and runtime caches.
- `booth/music-assistant-trial/.data/`: local VM selection and private backups.
- `.env` files, account credentials, OAuth tokens and Soloist keys.
- The Music Assistant VM, Docker volumes, provider pairing and Spotify's own
  downloaded library, which also live outside Git.

A fresh clone therefore starts with an empty lineup and no account connections.
This is expected. Development and automated tests do not require the original
Mac's credentials or festival audio. Use the built-in sound check or audio the
user supplies for playback checks. Transfer a real lineup or audio separately
only when the user needs it; never put private state into Git to make setup easier.

For live Spotify testing, the user must sign in on this computer and allow the
appropriate macOS Automation permission. Reconnect optional Spotify Web and Music
Assistant integrations through their setup screens when needed. Do not request
passwords or tokens in chat. Do not assume the original Mac's LAN addresses,
Homebrew locations, VM profiles or pairing are valid on the new computer.

## Product decisions to preserve

- This is **The Booth**, the Trappefest DJ-set organizer. The header subtitle is
  **Trappefest DJ Sets**.
- Keep the approved logo: two solid vinyl decks with the small La Trappe sign
  centered between them, without a crossfader.
- DJs can supply Spotify playlists, YouTube links or audio files; sets can be
  reordered, with separate previous/next controls for tracks and DJ sets.
- Reliability at set boundaries matters: recommendations must not escape the
  chosen Spotify set, and a handover must not be reported successful merely
  because the next player's UI appeared.
- SoundCloud is deferred. Do not implement it as part of machine setup.
- Automated tests use stand-ins for external services. A passing suite is not
  proof of real Spotify behavior or festival-length reliability. The rehearsal
  checks in `README.md` remain necessary on the actual playback computer.

## First actions for the receiving Codex

1. Inspect the checkout, OS, Node version and current Git status. Read this file,
   `README.md`, `package.json`, then the relevant current code.
2. Run `npm test` from `booth/` and report the actual result.
3. Start Booth at its canonical `/booth/` URL and verify the page/API respond,
   using an empty lineup or disposable local state rather than fabricating the
   original Mac's saved setup.
4. Report which machine-specific integrations are absent and what is ready for
   development. Ask for account interaction only when live testing requires it.
5. Continue with the user's next requested change. Keep work focused on `booth/`
   unless the user asks to modify another site in this repository.
