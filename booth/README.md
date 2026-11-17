# The Booth — Trappefest

The custom DJ lineup page, now using Music Assistant for Spotify, public YouTube
and local-file playback. The design, logo, saved sets and lineup editor are kept.
The Music Assistant interface is for administration; festival playback happens on
**http://127.0.0.1:4317/booth/**. Its browser player does not need to stay open.

## Files and website route

Everything for this app is in `website/booth/`. `index.html`, `style.css`, the
browser modules and logos sit directly in that folder, so the website's normal
page URL is `/booth/`. The website homepage links to it. The local companion also
serves the existing homepage at `/` and the working player at `/booth/`.

`server.mjs`, the media adapter, tests and package files support the local player.
`music-assistant-trial/` contains its VM setup, notes and ignored resolver runtime.
Saved mixes and the lineup remain in ignored `.data/`; account/session state and
private backups are not public website files.

The static website can serve the Booth page and assets, but cannot run Node,
Music Assistant or the audio relay. On a static host, the page explains this and
links to the local player. Playback currently requires the service on the festival
laptop; no remote/cloud playback deployment is implied by this folder move.

## Start on this Mac

The existing Music Assistant trial must be running:

```sh
cd booth
bash music-assistant-trial/start.sh
npm start
```

Node 20.19+ is recommended by the Sendspin dependency. The current server has also
been exercised on this Mac's Node 20.12. Build the bundled browser SDK after a
fresh dependency install or upgrade:

```sh
npm ci
npm run build
npm test
```

The service starts its own scoped media helper on loopback port 4323. Stop the old
trial `youtube-input.py` before starting Booth: both use that port. Music
Assistant's VM reaches the helper at `host.lima.internal:4323`. The helper uses the
isolated yt-dlp runtime in `./music-assistant-trial/.runtime/youtube-probe/` and
Deno at `/opt/homebrew/bin/deno`. It relays audio with byte-range support, keeping signed URLs and resolver headers
on the Mac; it saves no YouTube audio and uses no cookies or
paid YouTube account. This Mac-specific runtime is required for YouTube playback;
it is not a portable installation package yet.

Stop Booth with Ctrl-C; that also stops its media helper. Stop the trial VM with
`bash music-assistant-trial/stop.sh`. No login startup has been configured.
`PORT` and `BOOTH_DATA_DIR` remain supported for development; the helper uses the
same data directory. `BOOTH_NO_MEDIA=1` disables helper startup in isolated tests.

## Connect once

Choose **Playback setup → Connect Music Assistant**. Sign in on Music Assistant's
own local page using the account already created. It returns to Booth. No new
Spotify consent, pairing, or Soloist key is required.

Booth saves the resulting Music Assistant session token in ignored
`.data/music-assistant.json` with permissions 0600. It never returns this token to
browser JavaScript, logs it, or saves a password. The session expires under Music
Assistant's normal policy (30-day sliding window, 90-day absolute cap); reconnect
before the festival if needed. The browser audio WebSocket is authenticated by
the local service and restricted to the controlling Booth tab and same origin.
Do not share or commit `.data/`, the trial's data archives, or runtime sessions.

## Use the decks

Add a DJ and a Spotify playlist, public YouTube video/playlist, or audio file. Drag
rows or use up/down buttons to reorder. Use the large transport for tracks and
**Previous DJ / Next DJ** for sets. The first Play click enables browser audio;
automatic handovers reuse that audio context. Volume is local to this Booth output,
so each source uses the same output gain. Keep this page open and foregrounded.

**Check lineup** in Playback setup reads playlists and reports track counts or
unavailable metadata. It does not decode every track. Public YouTube extraction
can still break or reject an upload. Private, live and unknown-duration videos
are rejected instead of silently removed. Playlists are limited to 1,000 videos.
Spotify playlists must be accessible to the paired Premium host account.

Booth owns DJ order. Music Assistant receives the exact tracks of one DJ set at a
time, in order, with recommendations, repeat and shuffle disabled. The local
service waits for Music Assistant's explicit queue-ended signal, then starts the
next DJ from the **current** running order. Reordering future DJs does not rebuild
or interrupt the active audio queue. With Auto advance off, the queue stops at
that DJ's end. The final DJ stops the night; it does not wrap.

Seeking to a track's exact endpoint explicitly advances within the finite queue;
on its last track it completes the DJ set. Near-end seeks remain normal seeks,
with handover waiting for the confirmed queue end. Previous restarts a track after
five seconds, or goes to the previous track when pressed near its beginning.
Track controls stay within the active DJ set; DJ controls cross set boundaries.

**Broken tracks are retried, then skipped.** When one track fails (unavailable,
audio stops for 10 seconds, or it does not start within a minute), Booth retries
it once from about where it stopped. If it fails again it is skipped, and the page
says which track, in whose set, and why; each lineup row counts its skips. Tracks
already known to be unavailable (private or deleted YouTube videos, unplayable
Spotify tracks) are left out when the set loads and reported the same way;
**Check lineup** lists them in advance.

**Broken sets stop for a person.** Playback stops with a "Needs a look" error,
and never moves on to another DJ by itself, when three tracks fail in a row,
nothing in a set could be played, or there has been no audio for three minutes.
External queue edits, an expired controller lease and a lost audio connection
also stop playback. Retry the set or select another DJ. Play after an error
currently restarts the DJ set. A browser/service refresh requires another Play
click. The lineup persists; the in-progress run is not restored after restarting
Booth.

Loading a DJ set can take a while (playlist reads, YouTube resolution). While it
loads, the deck shows which DJ is getting ready and the main button becomes
**Cancel loading**. Cancelling before the old queue is replaced leaves the current
set playing; cancelling later leaves the deck stopped on that DJ, and Play restarts
it. Choosing another DJ in the lineup also interrupts a load. Other controls wait
for the load and say so. Background status checks never reject a button press.

The earlier direct Soloist/Spotify Connect and YouTube iframe players have been
removed. If `.data/soloist/` still exists from that experiment, it is unused
session/cache data and can be deleted.

## Reliability and remaining work

This is an integrated local prototype, not a guarantee of unattended playback.
There can be an audible gap between DJ sets while Music Assistant confirms the
finished queue and starts the next one. The browser identifies itself as `Web Browser`, allowing Music Assistant to
register it as a native browser player. Registration has a 25-second timeout. Spotify start/seek and YouTube resolution can also take
several seconds. Booth warms the requested YouTube input before starting and prepares upcoming
inputs in the background, to avoid Music Assistant timing out while a new link
resolves. Audio formats are checked before use; another available audio format
is tried when the highest-bitrate stream cannot be fetched. Internet/provider failures still require recovery by the host.

Tests cover finite queues, reordering, exact-end seeks, auto-off, final-stop,
unavailable sources, lost controllers, external queue edits and overlapping
commands, plus the existing lineup/upload/security regressions. Live validation
is recorded in `INTEGRATION-RESULTS.md`. Long-duration playback, every track in the
submitted playlists, VM restart recovery and interrupted-network testing still
need festival acceptance testing. SoundCloud remains deferred.
