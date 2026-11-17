#!/usr/bin/env python3
"""Local, scoped media input for Music Assistant. No cookies or saved streams."""
import json
import os
import re
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError

ROOT = Path(__file__).resolve().parent
RESOLVER = [str(ROOT / 'music-assistant-trial/.runtime/youtube-probe/bin/yt-dlp')]
AUDIO = Path(os.environ.get('BOOTH_DATA_DIR', ROOT / '.data')) / 'audio'
CACHE = {}
LOCKS = {}
LOCK = threading.Lock()


def resolve(video):
    with LOCK:
        video_lock = LOCKS.setdefault(video, threading.Lock())
    with video_lock:
        cached = CACHE.get(video)
        if cached and cached[0] > time.time() + 600:
            return cached[1], cached[2]
        result = subprocess.run(
            [*RESOLVER, '--ignore-config', '--no-cache-dir', '--js-runtimes',
             'deno:/opt/homebrew/bin/deno', '--socket-timeout', '15', '--retries', '1',
             '--extractor-retries', '1', '--no-playlist', '--skip-download',
             '--dump-single-json', f'https://www.youtube.com/watch?v={video}'],
            capture_output=True, text=True, timeout=90, check=True,
        )
        media = json.loads(result.stdout)
        formats = [f for f in media.get('formats', []) if f.get('vcodec') == 'none'
                   and f.get('acodec') not in (None, 'none') and f.get('ext') in ('m4a', 'webm')
                   and f.get('url') and f.get('protocol') in {'https', 'http'}]
        if not formats:
            raise RuntimeError('No direct AAC audio stream available.')
        # A listed format is not necessarily fetchable. Validate the available
        # audio formats, preferring the highest bitrate, before caching one.
        selected = None
        for candidate in sorted(formats, key=lambda f: f.get('abr') or 0, reverse=True):
            headers = {**media.get('http_headers', {}), **candidate.get('http_headers', {})}
            try:
                with urlopen(Request(candidate['url'], headers=headers, method='HEAD'), timeout=15):
                    selected = candidate
                    break
            except (URLError, TimeoutError):
                continue
        if selected is None:
            raise RuntimeError('No accessible audio format available.')
        url = selected['url']
        expires = int(parse_qs(urlparse(url).query).get('expire', [time.time() + 1800])[0])
        CACHE[video] = expires, url, headers
        return url, headers


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.serve()

    def do_HEAD(self):
        self.serve()

    def serve(self):
        path = urlparse(self.path).path
        if path == '/health':
            body = b'{"ready":true,"service":"booth-media-v1"}'
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            if self.command != 'HEAD':
                self.wfile.write(body)
            return
        match = re.fullmatch(r'/youtube/([A-Za-z0-9_-]{11})\.m4a', path)
        if match:
            try:
                # Fetch on the same host that resolved the signed URL, preserving
                # the resolver's request headers. Redirecting to the VM can fail
                # even when this host can decode the stream successfully.
                upstream = None
                for attempt in range(2):
                    url, headers = resolve(match[1])
                    if self.headers.get('Range'):
                        headers = {**headers, 'Range': self.headers['Range']}
                    try:
                        upstream = urlopen(Request(url, headers=headers, method=self.command), timeout=30)
                        break
                    except HTTPError as error:
                        if error.code not in (401, 403) or attempt:
                            raise
                        CACHE.pop(match[1], None)
                if upstream is None:
                    raise RuntimeError('No stream response')
            except (subprocess.SubprocessError, ValueError, KeyError, RuntimeError, URLError, TimeoutError):
                self.send_error(502, 'YouTube audio could not be resolved. Retry later.')
                return
            with upstream:
                self.send_response(upstream.status)
                for header in ('Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges'):
                    if upstream.headers.get(header):
                        self.send_header(header, upstream.headers[header])
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                if self.command != 'HEAD':
                    try:
                        while chunk := upstream.read(65536):
                            self.wfile.write(chunk)
                    except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
                        pass
            return
        match = re.fullmatch(r'/files/([a-f0-9-]{36}\.(?:mp3|wav|ogg|m4a|aac|flac|webm|mp4)|booth-soundcheck\.wav)', path)
        if not match:
            self.send_error(404)
            return
        file = AUDIO / match[1]
        if not file.is_file():
            self.send_error(404)
            return
        size = file.stat().st_size
        start, end = 0, size - 1
        partial = self.headers.get('Range')
        if partial:
            byte_range = re.fullmatch(r'bytes=(\d*)-(\d*)', partial)
            if not byte_range or not any(byte_range.groups()):
                self.send_error(416)
                return
            first, last = byte_range.groups()
            if first:
                start = int(first)
                if last:
                    end = min(end, int(last))
            else:
                start = max(0, size - int(last))
            if start > end or start >= size:
                self.send_error(416)
                return
        self.send_response(206 if partial else 200)
        self.send_header('Content-Type', {'mp3': 'audio/mpeg', 'wav': 'audio/wav', 'm4a': 'audio/mp4'}.get(file.suffix[1:], 'application/octet-stream'))
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Length', str(end - start + 1))
        if partial:
            self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        self.end_headers()
        if self.command != 'HEAD':
            try:
                with file.open('rb') as stream:
                    stream.seek(start)
                    remaining = end - start + 1
                    while remaining:
                        chunk = stream.read(min(65536, remaining))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        remaining -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def log_message(self, _format, *_args):
        pass  # Neither credentials nor signed media URLs belong in logs.


if __name__ == '__main__':
    print('Booth media input ready on loopback port 4323', flush=True)
    ThreadingHTTPServer(('127.0.0.1', 4323), Handler).serve_forever()
