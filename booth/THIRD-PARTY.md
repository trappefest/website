# Third-party tools

Booth has no npm dependencies.

- **Spotify desktop app** (official, Premium): plays Spotify sets from playlists downloaded in the app. Booth controls it through macOS AppleScript.
- **yt-dlp** with yt-dlp-ejs and Deno: downloads public YouTube sets before the festival. The pinned runtime lives in `music-assistant-trial/.runtime/youtube-probe/`.
- **ffprobe** (FFmpeg), optional: checks the length of downloaded files.
- **Music Assistant 2.10.12** in the local trial VM: reads Spotify playlist track lists while preparing. Not used for playback.

Provider availability and upstream changes remain outside Booth's control.
