# Music Assistant trial — 17 November 2026

## Current outcome

Spotify Soloist now pairs and plays through Music Assistant's built-in browser
player. A single queue successfully plays Spotify → public YouTube audio → a local
MP3. This is an isolated backend trial; The Booth's playback code is unchanged.

## Playback checks

| Check | Result |
| --- | --- |
| Submitted Spotify playlist | All 8 Misc tracks resolve in order. |
| Spotify audio | Draw Energy and Lose Control play. The pipeline shows Spotify FLAC input, encoded as OPUS for the browser player. |
| Natural Spotify playlist boundary | Lose Control played to its natural end without seeking, then Netsky YouTube started automatically and its position advanced. |
| Spotify seek to exact endpoint | Seeking Lose Control to 2:11 of 2:11 advanced to the YouTube track; playback advanced to 11 seconds. |
| YouTube seek just before endpoint | Seeking Netsky to 4:11 of 4:13 advanced automatically to the Hurrikane local mix; its position advanced to 11 seconds. |
| Final file endpoint | Seeking the final local mix to its exact 1:01:23 endpoint produced Playback finished. No recommendations were added. |
| Next across source types | Next from YouTube started the local mix, whose position advanced. |
| Previous across source types | Previous after 8 seconds restarted the local mix; pressing Previous again near its start returned to YouTube, which played. |
| Server restart and saved Spotify pairing | Passed: restarted the MA container while paused, then Lose Control played again and advanced beyond 1 minute without another key entry or pairing. |

Autoplay recommendations were disabled throughout the mixed-queue checks. The
queue tail was Osyris — Lose Control (Spotify) → Netsky — Give & Take (public
YouTube input) → Hurrikane's local MP3. Spotify queue jumps can take several
seconds to start; the tests do not establish seamless or zero-latency transitions.

## What made setup work

The initial shared Colima VM did not expose Spotify's multicast discovery to the
Mac's Wi-Fi. A Mac-only DNS-SD proxy resolved locally but still did not appear in
Spotify. It was stopped and its temporary records removed.

The user approved bridged networking and completed Colima's administrator setup.
The active VM is `booth-ma-lan`, Docker context `colima-booth-ma-lan`, with bridged
mode on `en0` and preferred route enabled. Its current LAN address is
`192.168.0.249`. A temporary advertisement from inside the VM resolved on the Mac
over physical Wi-Fi interface 15. The user then completed Soloist consent, key
entry, and Spotify pairing. No password or key was read or copied by the agent.

Music Assistant is pinned to 2.10.12, official image digest:
`sha256:7eb272e2e13da9a5d61dcbc4e1fcfc734776222b23f2825a9b5690d4427cfafb`.
The source is the official Spotify Soloist binary, installed as 1.3.10.76.
The community librespot engine failed with audio-key/decode errors before the
switch to Soloist.

The original `booth-ma` VM is stopped and retained for rollback. Its volume was
exported while Music Assistant was stopped, into an ignored local archive with
permissions 0600, then imported into a separate volume in the LAN VM. That private
archive contains account state and must not be shared or committed. See
`NETWORK-CHANGE.md` for access implications and rollback. The default Docker
context remains `default`.

## YouTube scope

No paid YouTube account is available. This test uses a small custom `yt-dlp`
2026.10.26 adapter, not Music Assistant's paid YouTube Music provider. It binds to
Mac loopback on port 4323; the container reaches it through `host.lima.internal`.
It resolves fresh expiring AAC stream URLs and saves no media. Only the Netsky
video and the first Dj Nickiee one-hour mix are accepted by this trial helper.

The actual submitted YouTube playlist expands to 23 entries in order, named
Now That's What I Call Bounce Playlist. Its first one-hour mix resolves and four
seconds decode both from the beginning and near its end. All 23 streams have not
been verified. Netsky was previously blocked by the YouTube embed player and now
plays through the audio input. Public extraction can break or fail on other uploads.
The resolver reported no supported JavaScript runtime enabled; a production
adapter needs that configured and explicit failure handling.

## Remaining before festival use

This trial does not establish complete reliability. Still needed: a production
YouTube playlist adapter, unavailable-track and network-loss recovery, rapid
transport stress, volume consistency, long-duration playback, full submitted-playlist playback, VM
restart recovery, and integration of reorderable DJ-set groups into The Booth.
Music Assistant currently queues tracks, not the Booth's named DJ-set groups.
Volume readings changed between 2% on some Spotify observations and 14% on the
other sources; the test did not isolate external volume changes from engine
behavior. Check levels under controlled conditions before festival use.
The YouTube helper must remain running. Keep one browser-player tab active.

The original Booth page is available at port 4317; its web process was restarted
when it was found no longer listening. Its saved lineup remains unchanged:
`8bc730e49a3a2e3621ff8558422b310e3b6c91a56de7f9d76435d8e9275b1192`.
No Spotify key was copied from The Booth. Its previous Spotify playback session
was not restored or verified as part of this Music Assistant trial.
