# Booth integration — 17 November 2026

> **Superseded.** These results describe the earlier Music Assistant playback design. Booth now plays offline: Spotify sets in the Spotify app, and files and downloaded YouTube audio on the Booth page. See README.md.

The existing Booth page now controls Music Assistant and receives audio through
the official Sendspin JavaScript client. Music Assistant's separate browser player
is not used for Booth playback. The original design, logo and four saved sets are
preserved. The lineup file remains byte-for-byte unchanged, SHA-256:
`8bc730e49a3a2e3621ff8558422b310e3b6c91a56de7f9d76435d8e9275b1192`.

## Verified

- User completed native Music Assistant sign-in and returned to Booth. Its private
  session-token file has permissions 0600; credentials are not returned in bootstrap.
- All four sources pass Check lineup: Spotify has eight ordered tracks, YouTube
  has 23 ordered videos, and each uploaded mix is one track.
- Spotify plays through Booth's native browser player. All eight playlist tracks
  were navigated in order; these were start/transport checks, not full listens.
- On the native browser-player path, a near-end seek on the last Spotify track
  followed by a natural finish automatically started the first YouTube mix.
  Its playback position advanced beyond 20 seconds without another click.
- YouTube plays through the scoped media relay, including the first and second
  mixes of the actual submitted playlist. Next track successfully starts item two.
- A near-end seek inside YouTube advanced from the first to second mix in an
  earlier relay run. This did not prematurely finish the 23-video DJ set.
- On the final native-browser build, Next DJ switches from YouTube to the final
  uploaded MP3, which advances beyond 30 seconds. Seeking to its exact endpoint
  produces SET FINISHED and stops the night without wrapping. The page is left
  stopped in this state.
- 47 automated checks pass, including the existing lineup/upload/security tests
  and new finite queue, end-seek, auto-off, final-stop, unexpected-skip, overlapping
  command, lost-controller, registration and media-range checks.

## Fixes found during live testing

A custom product name caused Music Assistant to register Booth as a generic
protocol speaker with a universal-player wrapper. That path intermittently became
idle during playback. Booth now reports its actual device category, Web Browser,
and uses the native browser queue, matching the successful earlier MA trial.

Redirecting signed YouTube URLs to the VM produced 403 errors even when a short
sample decoded on the Mac. The scoped helper now relays the audio itself,
preserving resolver request headers and supporting byte ranges. It saves no audio.
Resolution/format validation stays on the Mac. Deno 2.9.8 was installed through
Homebrew for yt-dlp's supported JavaScript runtime. A separate pinned resolver was
also installed in `/data/booth-resolver` in the trial volume during diagnosis; the
active relay does not use that copy.

Cold YouTube resolution could exceed MA's metadata timeout. The requested input
is now warmed before playback; upcoming inputs warm in the background. A failed
future warmup cannot block a valid current/next track. Listed audio formats are
checked for access, with other available formats tried before reporting failure.

Brief idle states during seek/end settling are not completion signals. Booth
waits for MA's explicit queue-ended flag. It stops on unavailable entries,
unexpected early skips, external queue changes or a lost output/controller.

## Limits

This is a working integrated prototype, not a festival-readiness guarantee.
The full duration of all eight Spotify tracks and all 23 long YouTube mixes has
not been played. Some YouTube formats returned errors during testing; metadata
counts do not certify playback of every item. Public extraction remains dependent
on YouTube and yt-dlp. A source that cannot be played requires host intervention.

A finite MA queue is loaded per DJ set. Reordering changes the next set without
rebuilding the active queue, but a set-to-set gap is possible while MA confirms an
end and starts the next source. Long-duration stability, measured handover gaps,
network interruption/recovery, volume consistency, VM restart recovery and all
submitted tracks still require acceptance testing. Refreshing/restarting Booth
requires a Play click and currently restarts the selected DJ set after an error.

## Website-root relocation

All project sources, page assets, local lineup/uploads, trial setup and resolver
runtime now live under `website/booth/`. The page entry is `booth/index.html`,
with relative assets and API/WebSocket requests scoped to `/booth/`. The root
website homepage links to it. The local service serves both `/` and `/booth/`.

The private lineup retained the same checksum and the connection token retained
0600 permissions. The trial VM's read-only audio mount now points at
`website/booth/.data/audio`; its container was recreated against the existing
named data volume. Startup scripts handle a moved audio mount without deleting
provider/account data. The resolver's local launchers were relocated and its
version verified. The 48-test regression suite and canonical-route checks pass.
Spotify played through `/booth/` after the VM restart without a new key or pairing.
The service was restarted and left ready for playback.

The static website page links to the local service when its API is unavailable;
it does not pretend that static hosting can run the audio backend.
