#!/usr/bin/env python3
"""Resolve public YouTube audio and decode a short sample without saving media."""

import argparse
import json
import re
import shutil
import subprocess
from pathlib import Path
from urllib.parse import urlparse


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url")
    parser.add_argument("--near-end", action="store_true")
    args = parser.parse_args()
    parsed = urlparse(args.url)
    if parsed.scheme != "https" or parsed.hostname not in {
        "youtube.com", "www.youtube.com", "music.youtube.com", "youtu.be"
    }:
        parser.error("Use a public HTTPS YouTube video URL.")
    resolver = Path(__file__).parent / ".runtime/youtube-probe/bin/yt-dlp"
    ffmpeg = shutil.which("ffmpeg")
    if not resolver.exists() or not ffmpeg:
        parser.error("Install the isolated yt-dlp environment and FFmpeg first; see README.")
    try:
        result = subprocess.run(
            [str(resolver), "--ignore-config", "--no-cache-dir", "--socket-timeout", "15",
             "--retries", "1", "--extractor-retries", "1", "--no-playlist",
             "--skip-download", "--dump-single-json", args.url],
            capture_output=True, text=True, timeout=90, check=True,
        )
        media = json.loads(result.stdout)
        formats = [item for item in media.get("formats", []) if item.get("vcodec") == "none"
                   and item.get("acodec") not in (None, "none") and item.get("url")]
        if not formats:
            raise RuntimeError("No playable audio-only format was resolved.")
        stream = max(formats, key=lambda item: item.get("abr") or 0)
        position = max(0, (media.get("duration") or 0) - 6) if args.near_end else 0
        command = [ffmpeg, "-nostdin", "-v", "error", "-progress", "pipe:1"]
        if position:
            command += ["-ss", str(position)]
        command += ["-i", stream["url"], "-t", "4", "-f", "null", "-"]
        decoded = subprocess.run(command, capture_output=True, text=True, timeout=45, check=True)
        if "progress=end" not in decoded.stdout or "out_time_us=4000000" not in decoded.stdout:
            raise RuntimeError("Four seconds of decoded audio were not confirmed.")
        print(json.dumps({"id": media["id"], "title": media.get("title"),
                          "duration": media.get("duration"), "seek_position": position,
                          "decoded_seconds": 4, "codec": stream.get("acodec"),
                          "account_used": False, "media_saved": False}, indent=2))
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, RuntimeError,
            ValueError, KeyError) as error:
        # Stream URLs carry temporary signatures. Keep them out of reports/logs.
        detail = getattr(error, "stderr", None) or str(error)
        if isinstance(detail, bytes):
            detail = detail.decode(errors="replace")
        detail = re.sub(r"https?://[^\s]+", "[URL]", detail)
        print(json.dumps({"error": detail[-1600:]}))
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
