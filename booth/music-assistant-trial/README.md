# Music Assistant playback trial

Separate evaluation of Music Assistant as The Booth's playback backend. No Booth
code, playlist, or Spotify credentials are changed by this trial.

## Run

Requires the Homebrew `colima` and `docker` packages. From this directory:

```sh
bash start.sh
```

Open <http://127.0.0.1:8095>. The existing Booth stays on port 4317.

The initial `booth-ma` VM uses two CPUs and 4 GiB RAM, with a 30 GiB sparse data
disk. It does not start at login or change the default Docker context. The VM
mounts only the existing Booth audio folder, read-only. Music Assistant sees that
folder at `/media`; its own database and credentials stay in the separate Docker
volume `booth-ma-data`, outside the repository.

Pinned server image: `ghcr.io/music-assistant/server:2.10.12`.
Host networking applies inside the Linux VM. Colima forwards local service ports
to the Mac; this trial targets the built-in browser player, not LAN speakers.

## Active bridged trial

The user approved a bridged trial and completed Colima's administrator setup.
The active profile is `booth-ma-lan`, with Docker context `colima-booth-ma-lan`.
It has its own imported copy of the private Music Assistant volume; the original
`booth-ma` VM is stopped and retained for rollback. Only one should run at a time.
`start.sh` follows the ignored `.data/active-profile` marker and currently starts
the LAN trial. `stop.sh` stops either named trial VM if running.

See `NETWORK-CHANGE.md` for access implications and rollback. The private data
archive in `.data/` contains account state and must not be shared or committed.
Do not reimport that old archive into an already populated LAN volume.

## Account setup

Create the local administrator account in the web interface. Add Local Files with
path `/media`, then enable the built-in web player. Add Spotify
using Music Assistant's provider setup. This trial uses the community librespot engine. Enter credentials directly in that setup;
do not put cookies, passwords, API keys, or auth tokens in this repository.

The YouTube Music provider requires a paid account and its documented token helper
and cookie setup. Provider playback is not verified until actual audio starts.

The host has no paid YouTube account. A separate trial uses `yt-dlp` to resolve
public YouTube audio and supply ordinary HTTP streams, rather than using that
provider. It requires a custom adapter before it can be part of The Booth: stream
URLs expire and must be resolved again when needed. This is not an out-of-the-box
Music Assistant YouTube feature, and does not establish full queue reliability.

## Public YouTube stream probe

The Mac's pre-existing `yt-dlp` is from 2023. A separate current version is installed
under this directory's ignored `.runtime/`; the system copy is untouched:

```sh
uv venv .runtime/youtube-probe --python python3
uv pip install --python .runtime/youtube-probe/bin/python 'yt-dlp[default]==2026.10.26'
python3 probe-youtube.py 'https://www.youtube.com/watch?v=4YeNC-CXQiQ'
python3 probe-youtube.py 'https://www.youtube.com/watch?v=xQ12XQYfRMI' --near-end
```

The probe ignores user configuration and uses no account cookies. It resolves one
video and decodes four seconds with FFmpeg, writing no media file. It prints only
test metadata, not signed stream URLs. This tests resolution/decoding, not audible
browser output or Music Assistant queue transitions.

## Public YouTube input adapter

Run in a separate terminal while evaluating the mixed queue:

```sh
.runtime/youtube-probe/bin/python youtube-input.py
```

It binds only to Mac loopback on port 4323. The container reaches it through
`http://host.lima.internal:4323`. It accepts only the two trial video IDs, resolves
an AAC stream on demand, and caches its signed URL until ten minutes before expiry.
No media is saved. The Music Assistant tracks retain these stable URLs:

- `http://host.lima.internal:4323/youtube/4YeNC-CXQiQ.m4a`
- `http://host.lima.internal:4323/youtube/xQ12XQYfRMI.m4a`

Stop the adapter with Ctrl-C in that terminal. `stop.sh` stops the VM only; it does
not stop an independently running adapter. This is a deliberately limited test
input, not a general playlist adapter or a production service.

For this Mac-only trial, Webserver → Internal URL is set to
`http://127.0.0.1:8095`. Automatic detection advertised a VM address unreachable
from the Mac, breaking the Spotify callback. This setting does not expose a port
or change authentication. A later LAN deployment needs its own reachable URL.

## Earlier shared-VM discovery experiment (unsuccessful)

The original shared trial VM's multicast discovery did not reach the Mac's network. If the setup
stays on the combined download/pairing screen, a completed download can look like
a stall. A temporary helper follows the VM's changing pairing ports:

```sh
.runtime/youtube-probe/bin/python pairing-discovery.py
```

It uses the container's public mDNS service information and the public Spotify
`getInfo` endpoint. It reads no credentials. It registers a proxy advertisement
with macOS `dns-sd -lo`, visible only on this Mac and pointing to loopback; phones
cannot use it. Select the device in Spotify on this Mac. The helper stops after
ten minutes or Ctrl-C and removes its entries. The entry resolved in macOS but did not appear in Spotify. This helper is retained
for the diagnostic record and should not be used for the active bridged trial.
The bridged VM now has verified multicast discovery over Wi-Fi.

## Operating the active Spotify trial

Soloist pairing is completed on the bridged VM. Use Music Assistant's controls
for playback, seek, and track changes. Its one-time “Music Assistant Pairing”
device disappears after setup; an active session is named “Music Assistant
Playback”. Starting another Spotify session on the same account can interrupt
this one. Keep one built-in browser-player tab active.

The current mixed queue and end-seek results are in `RESULTS.md`. These are
backend trial results; The Booth does not yet use this engine.

## Acceptance checks

- Resolve the actual submitted Spotify and YouTube playlists, preserving order.
- Confirm the previously non-embeddable YouTube tracks play through this backend.
- Play Spotify → YouTube → a local MP3 through the same browser player.
- Check natural boundaries, endpoint seeks, rapid Next/Previous, and pause/resume.
- Confirm no recommendations escape either submitted playlist.
- Observe disconnect behavior and unavailable-track handling.
- Keep a clear distinction between a track queue and reorderable whole DJ sets.

## Stop

```sh
bash stop.sh
```

This stops either named trial VM and preserves the trial data. It leaves The Booth
running. To inspect the trial container:

```sh
docker --context colima-booth-ma-lan ps --filter name=booth-music-assistant
docker --context colima-booth-ma-lan logs --tail 50 booth-music-assistant
```

References:
[server installation](https://www.music-assistant.io/installation/),
[Spotify](https://www.music-assistant.io/music-providers/spotify/),
[YouTube Music](https://www.music-assistant.io/music-providers/youtube-music/).
