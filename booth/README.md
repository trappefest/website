# The Booth — Trappefest

The DJ lineup page and player for the festival. DJs hand in a Spotify playlist, a
YouTube playlist or video, or an audio file, and don't need to do anything else.

**Online, nothing needs preparing**: add a DJ and press Play. **For a night with no
internet**, the host prepares everything once beforehand (see Offline setup).

- **Spotify sets** play in the official Spotify desktop app. Booth controls the app:
  it starts each set, follows the tracks and stops exactly at the end of the set.
  Online, Booth reads the playlist's track list (through Music Assistant) the first
  time the set plays, and remembers it. Offline, Spotify plays what was downloaded
  in the app.
- **YouTube sets** play on the Booth page. Online, they stream; downloaded tracks
  (from Prepare offline) play from this laptop, with or without internet.
- **Audio files** play on the Booth page.

Festival playback happens on **http://127.0.0.1:4317/booth/**. Keep that page open.

Moving development to another computer? See [HANDOFF.md](HANDOFF.md) for cloning,
startup, the current architecture, and the local data that Git does not transfer.

## Start on this Mac

Double-click **Start The Booth** (`Start The Booth.command`) in this folder. It
starts the local service, keeps the Mac awake, opens Spotify and opens the Booth
page. No internet is needed. Keep its Terminal window open all night: closing it
stops The Booth. If Booth is already running, it just opens the page. Drag it to
the Dock or the Desktop to keep it handy.

Opening `index.html` directly doesn't work: the page needs the local service.

From a terminal, the same thing is:

```sh
cd booth
caffeinate -dims npm start
```

Node 20.19+ is recommended. There are no npm dependencies. Stop Booth with Ctrl-C.
`PORT` and `BOOTH_DATA_DIR` are supported for development.

The first time Booth controls Spotify, macOS asks whether the app running Booth
(Terminal, for example) may control Spotify. Allow it. If it was refused, turn it
back on in System Settings → Privacy & Security → Automation.

## Before an offline festival: Offline setup

Only needed when there will be no internet. Open **Offline setup** (top right). It
has three steps:

1. **Prepare offline** (online). Booth saves each Spotify playlist's exact track list
   and downloads every YouTube set into `.data/offline/youtube/`, checking each
   file's length. Spotify track lists are read through the local Music Assistant
   (`bash music-assistant-trial/start.sh`, then **Connect Music Assistant** once).
   That is all Music Assistant is used for, and it is not needed on the night.
   Run Prepare offline again whenever a DJ changes their playlist. Already
   downloaded videos are kept.
2. **Download in Spotify** (online). For each Spotify DJ, **Open in Spotify** opens the
   playlist in the Spotify app; switch on **Download** and let it finish. This
   needs Premium, signed in on this laptop, and online at least once in the 30
   days before the festival.
3. **Check offline** (Wi-Fi off). Booth refuses to run this check while online. It
   plays every Spotify track for a moment at volume 0 (then puts the volume back)
   and confirms every file is present. Tracks Spotify can't play offline are
   listed now and left out on the night.

Each lineup row shows whether its set is ready for a night offline: `PLAYS ONLINE`
(not prepared), `PLAYS ONLINE · 12 OF 23 DOWNLOADED`, `PLAYS ONLINE · NOT CHECKED
OFFLINE`, `2 NOT DOWNLOADED IN SPOTIFY`, or `READY OFFLINE`.

To rehearse the festival while online, start Booth with `BOOTH_OFFLINE=1 npm start`:
it then behaves as if there were no internet (YouTube doesn't stream). Spotify itself
still streams unless Wi-Fi is off, so the real test is Check offline with Wi-Fi off.

A changed playlist link makes the saved set stale, and Booth won't guess. Prepare it
again.

## Use the decks

Add a DJ and a Spotify playlist, a public YouTube video or playlist, or an audio file.
Drag rows or use the up/down buttons to reorder. Use the large transport for
tracks and **Previous DJ / Next DJ** for sets. The first Play click allows this
page to play sound. The volume slider sets both the page and the Spotify app.

Booth owns the DJ order. When a set ends, the next DJ in the **current** running
order starts. Reordering future DJs never interrupts the set that's playing. With
Auto advance off, playback stops at the end of the set. The final DJ stops the
night; it does not wrap. A Spotify set stops after its last track (or its marked
final track), so Spotify's own Autoplay never takes over. Within a Spotify set,
Spotify moves from track to track by itself, so its crossfade and transition
settings apply. There is a short gap between DJ sets.

**Break between sets** (next to Auto advance) adds silence, in seconds, between
sets when Auto advance moves to the next DJ. The deck counts it down; Play starts
the next DJ straight away, and switching Auto advance off cancels it. It is saved
on this laptop (`.data/settings.json`). Choosing a DJ yourself never waits.

**Estimated start time** on each upcoming set is the current time, plus what is
left of the set playing now, plus the length of every set before it, plus a break
between each pair. It follows the clock, so a pause pushes every start back. Booth
learns each set's length in the background: file lengths on this laptop, Spotify
and YouTube track lists while online. A set whose length isn't known yet shows
`unknown` for itself and every set after it.

Shuffle and repeat are switched off in Spotify whenever a set starts, and again
if someone switches them on in the app.

Spotify stays in the background while a set plays: skipping, going back, seeking,
pausing and volume never bring it forward. Starting a Spotify set is the
exception. Spotify itself comes to the front when a playlist starts, so the Spotify
window shows for about a second before Booth switches back to the app you were
using.

**Online, that can be avoided**: connect Spotify once (Offline setup → *Online: no
Spotify window*). Booth then starts each Spotify set through Spotify's servers, as
a phone does with "Connect to a device", and the app plays without coming forward.
This needs a free app at developer.spotify.com with the Redirect URI shown in the
panel (`http://127.0.0.1:4317/booth/api/spotify/callback`), and the Spotify account
that plays the sets. Booth stores only the app's Client ID and a renewable login in
`.data/spotify.json` (0600); no password or client secret. Offline, or if a remote
start fails, Booth starts the set through the app as before, and the panel says so.

## When something goes wrong

**Broken tracks are retried, then skipped.** When one track fails (its file
can't be read, Spotify can't play it offline, the audio stops for 10 seconds,
or it doesn't start within 20 seconds), Booth retries it once from about where it
stopped. If it fails again it is skipped, and the page says which track, in
whose set, and why. Each lineup row counts its skips. Tracks already known to be
missing are left out when the set starts and reported the same way.

**Broken sets stop for a person.** Playback stops with a "Needs a look" error, and
never moves on to another DJ by itself, when three tracks fail in a row,
nothing in a set could be played, or there has been no audio for three minutes.
It also stops when Spotify starts playing something that isn't in the set
(someone used the Spotify app), or when a file set needs the Booth page and the
page has closed or stopped playing audio. A Spotify set keeps playing without the
page. Keep the Booth tab open and in front anyway: browsers may put background
tabs to sleep (in Chrome, turn off Memory Saver for the night).

After the page closed or stopped, the main **Play** button picks the set up at
the same track, a few seconds before where it stopped. Choosing a DJ in the
lineup starts that set from the top.

Loading a set is usually quick. While it loads, the main button becomes **Cancel
loading**. Cancelling before the old set stops leaves it playing. Cancelling later
leaves the deck stopped on that DJ, and Play restarts it.

## Files

Everything for this app is in `website/booth/`. The page (`index.html`,
`style.css`, `app.mjs`, `file-deck.mjs`, `core.mjs`, logos) is served at `/booth/`.

| File | Role |
| --- | --- |
| `server.mjs` | Local service: lineup, controller lease, API, file serving |
| `engine.mjs` | Running order, track and set recovery rules |
| `decks.mjs` | Spotify deck (follows the Spotify app) and page deck (instructs the page) |
| `spotify-app.mjs` | AppleScript bridge to the Spotify desktop app |
| `offline.mjs` | Prepare offline, YouTube downloads, offline check, readiness |
| `music-assistant.mjs` | Reads Spotify track lists through Music Assistant (preparation only) |
| `file-deck.mjs` | Plays local files in the page and reports back |

The lineup, uploads, saved track lists (`offline.json`), downloaded audio and the
Music Assistant token (`music-assistant.json`, 0600) live in ignored `.data/`. Do
not share or commit `.data/` or the Music Assistant trial's data archives.

YouTube downloads use the yt-dlp runtime in
`./music-assistant-trial/.runtime/youtube-probe/` (or `yt-dlp` on the PATH) with
Deno at `/opt/homebrew/bin/deno`, and ffprobe to check file lengths when it is
installed. No cookies or YouTube account are used.

The static website can serve the Booth page, but can't run the local service; on
a static host the page links to the local player.

## Tests and remaining work

```sh
npm test
```

Tests cover the running order, the Spotify deck (natural advance, offline skips,
stopping at the end of a set, someone else using the app), the page deck,
recovery rules, Prepare offline and Check offline with stand-ins for yt-dlp and
Spotify, and the server's security and file-serving rules.

The Spotify app's behaviour can't be tested automatically. Before the festival,
rehearse on this laptop with Wi-Fi off: a full Spotify set with a handover to a
file set and back, a set with a marked final track, and an overnight run with the
page in the background.
