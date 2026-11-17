# Playback dependencies

The browser audio client bundles the official [Sendspin JavaScript SDK](https://github.com/Sendspin/sendspin-js), version 6.0.0 (Apache-2.0), and its dependencies. The bundle is built locally from the pinned npm lockfile with `npm run build`; retained license comments are included in the generated file.

Music Assistant 2.10.12 runs separately in the existing local trial VM. Spotify playback uses its already-paired official Soloist integration. Public YouTube resolution uses yt-dlp 2026.10.26 with yt-dlp-ejs 0.8.0 and Deno. Provider availability and upstream changes remain outside Booth's control.
