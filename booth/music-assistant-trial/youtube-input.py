#!/usr/bin/env python3
"""Loopback-only public YouTube input for the isolated Music Assistant trial."""

import json
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent
RESOLVER = ROOT / ".runtime/youtube-probe/bin/yt-dlp"
VIDEOS = {"4YeNC-CXQiQ", "xQ12XQYfRMI"}
CACHE = {}
LOCK = threading.Lock()


def resolve(video):
    with LOCK:
        cached = CACHE.get(video)
        if cached and cached[0] > time.time() + 600:
            return cached[1]
        result = subprocess.run(
            [str(RESOLVER), "--ignore-config", "--no-cache-dir", "--socket-timeout", "15",
             "--retries", "1", "--extractor-retries", "1", "--no-playlist",
             "--skip-download", "--dump-single-json", f"https://www.youtube.com/watch?v={video}"],
            capture_output=True, text=True, timeout=90, check=True,
        )
        media = json.loads(result.stdout)
        formats = [f for f in media.get("formats", []) if f.get("vcodec") == "none"
                   and f.get("acodec") not in (None, "none") and f.get("ext") == "m4a"
                   and f.get("url") and f.get("protocol") in {"https", "http"}]
        if not formats:
            raise RuntimeError("No direct AAC audio stream available.")
        url = max(formats, key=lambda f: f.get("abr") or 0)["url"]
        expires = int(parse_qs(urlparse(url).query).get("expire", [time.time() + 1800])[0])
        CACHE[video] = expires, url
        return url


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.serve()

    def do_HEAD(self):
        self.serve()

    def serve(self):
        path = urlparse(self.path).path
        if path == "/health":
            body = b'{"ready":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
            return
        video = path.removeprefix("/youtube/").removesuffix(".m4a")
        if path != f"/youtube/{video}.m4a" or video not in VIDEOS:
            self.send_error(404)
            return
        try:
            url = resolve(video)
        except (subprocess.SubprocessError, ValueError, KeyError, RuntimeError):
            self.send_error(502, "Public YouTube audio could not be resolved. Retry later.")
            return
        self.send_response(302)
        self.send_header("Location", url)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, _format, *_args):
        # Do not log expiring signed stream URLs or request headers.
        print(f"{self.command} {urlparse(self.path).path}", flush=True)


if __name__ == "__main__":
    print("Trial YouTube input: http://127.0.0.1:4323", flush=True)
    ThreadingHTTPServer(("127.0.0.1", 4323), Handler).serve_forever()
