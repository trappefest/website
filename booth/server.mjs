import http from 'node:http';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename, stat, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { spotifyUri, youtubeSource } from './core.mjs';
import { MusicAssistantEngine } from './music-assistant.mjs';
import WebSocket, { WebSocketServer } from 'ws';

const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(process.env.BOOTH_DATA_DIR || path.join(root, '.data'));
const publicDir = root;
const websiteDir = path.dirname(root);
const port = Number(process.env.PORT || 4317);
const token = randomBytes(32).toString('hex');
const origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
await mkdir(path.join(dataDir, 'audio'), { recursive: true });
let lineup = { revision: 0, sets: [] };
try { lineup = JSON.parse(await readFile(path.join(dataDir, 'lineup.json'), 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw new Error('Cannot read saved lineup. Restore .data/lineup.json before starting.'); }
const clients = new Set();
let lease = null;
let saving = false;
const engine = new MusicAssistantEngine({ dataDir, root, getLineup: () => lineup,
  hasController: () => lease && lease.expires > Date.now() });
engine.on('state', state => broadcast('engine', state));
await engine.init();
// Generate the same gentle sound check for the server-owned queue.
const sound = Buffer.alloc(44 + 22050 * 4 * 2);
sound.write('RIFF'); sound.writeUInt32LE(sound.length - 8, 4); sound.write('WAVEfmt ', 8);
sound.writeUInt32LE(16, 16); sound.writeUInt16LE(1, 20); sound.writeUInt16LE(1, 22);
sound.writeUInt32LE(22050, 24); sound.writeUInt32LE(44100, 28); sound.writeUInt16LE(2, 32); sound.writeUInt16LE(16, 34);
sound.write('data', 36); sound.writeUInt32LE(sound.length - 44, 40);
for (let i = 0; i < 22050 * 4; i++) { const t = i / 22050, beat = t % .5;
  const signal = Math.sin(2 * Math.PI * (beat < .09 ? 95 : 220) * t) * Math.exp(-beat * 15) * Math.min(1, t * 30) * Math.min(1, (4 - t) * 15) * .14;
  sound.writeInt16LE(Math.round(signal * 32767), 44 + i * 2); }
await writeFile(path.join(dataDir, 'audio/booth-soundcheck.wav'), sound);
let mediaProcess;
if (!process.env.BOOTH_NO_MEDIA) {
  const python = path.resolve(root, './music-assistant-trial/.runtime/youtube-probe/bin/python');
  if (existsSync(python)) {
    mediaProcess = spawn(python, [path.join(root, 'media-input.py')], { env: { ...process.env, BOOTH_DATA_DIR: dataDir }, stdio: 'ignore' });
    mediaProcess.on('error', () => broadcast('notice', { message: 'Media adapter could not start. Check Playback setup.' }));
  }
}

function broadcast(type, value) {
  for (const client of clients) client.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);
}
function json(res, code, value) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
async function body(req) {
  let text = '';
  for await (const chunk of req) { text += chunk; if (text.length > 1024 * 1024) fail('Request too large.', 413); }
  try { return JSON.parse(text); } catch { fail('Invalid JSON.'); }
}
function authorized(req) {
  const supplied = String(req.headers['x-booth-token'] || '');
  return supplied.length === token.length && timingSafeEqual(Buffer.from(supplied), Buffer.from(token));
}
function owner(req) {
  if (!lease || lease.expires < Date.now() || req.headers['x-booth-owner'] !== lease.id) fail('Another tab controls playback. Use Take control on this page.', 409);
}
function cleanSet(set) {
  if (!set || !/^[a-f0-9-]{36}$/.test(set.id)) fail('Invalid set ID.');
  const dj = String(set.dj || '').trim().slice(0, 80);
  const title = String(set.title || '').trim().slice(0, 120);
  if (!dj) fail('Give this set a DJ name.');
  const common = { id: set.id, dj, title, source: set.source };
  if (set.source === 'spotify') {
    const uri = spotifyUri(set.url);
    const finalTrack = set.finalTrack ? spotifyUri(set.finalTrack, 'track') : '';
    if (!uri || (set.finalTrack && !finalTrack)) fail('Use a valid Spotify playlist or final-track link.');
    return { ...common, url: uri, finalTrack };
  }
  if (set.source === 'youtube') {
    if (!youtubeSource(set.url)) fail('Use a YouTube or YouTube Music playlist/video link.');
    return { ...common, url: String(set.url).slice(0, 2048) };
  }
  if (set.source === 'file') {
    const file = String(set.file || '');
    if (!/^[a-f0-9-]{36}\.(mp3|wav|ogg|m4a|aac|flac|webm|mp4)$/i.test(file) || !existsSync(path.join(dataDir, 'audio', file))) fail('Audio file missing. Attach it again.');
    return { ...common, file, filename: String(set.filename || 'Audio file').slice(0, 200) };
  }
  if (set.source === 'soundcheck') return common;
  fail('Unknown source.');
}
const mime = { '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.html': 'text/html', '.css': 'text/css', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.webm': 'audio/webm' };
async function serveFile(req, res, file) {
  const info = await stat(file);
  if (!info.isFile()) fail('Not found.', 404);
  const headers = { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  let start = 0, end = info.size - 1;
  if (req.headers.range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (!match || (!match[1] && !match[2])) { res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }); return res.end(); }
    if (!match[1]) start = Math.max(0, info.size - Number(match[2]));
    else { start = Number(match[1]); if (match[2]) end = Math.min(end, Number(match[2])); }
    if (start > end || start >= info.size) { res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }); return res.end(); }
    headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(req.headers.range ? 206 : 200, headers);
  if (req.method === 'HEAD') return res.end();
  await pipeline(createReadStream(file, { start, end }), res);
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  try {
    if (!hosts.has(req.headers.host)) fail('Invalid host.', 403);
    if (req.headers.origin && !origins.has(req.headers.origin)) fail('Invalid origin.', 403);
    if (req.headers['sec-fetch-site'] === 'cross-site') fail('Cross-site access denied.', 403);
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (['GET', 'HEAD'].includes(req.method) && ['/', '/index.html'].includes(url.pathname)) {
      return await serveFile(req, res, path.join(websiteDir, 'index.html'));
    }
    if (['GET', 'HEAD'].includes(req.method) && ['/img/home_trappe_bg.jpg', '/favicon.ico'].includes(url.pathname)) {
      return await serveFile(req, res, path.join(websiteDir, url.pathname.slice(1)));
    }
    if (url.pathname === '/booth') {
      res.writeHead(308, { Location: '/booth/' + url.search }); return res.end();
    }
    // Canonical site route. Root API aliases remain for earlier local clients.
    if (url.pathname.startsWith('/booth/')) url.pathname = url.pathname.slice('/booth'.length);
    if (url.pathname.startsWith('/api/') && !['GET', 'HEAD'].includes(req.method) && !authorized(req)) fail('Reload the page to reconnect.', 403);
    if (req.method === 'GET' && url.pathname === '/api/bootstrap') return json(res, 200, { token, lineup, engine: engine.snapshot() });
    if (req.method === 'POST' && url.pathname === '/api/engine/connect') {
      return json(res, 200, { url: engine.beginConnection(`http://${req.headers.host}`) });
    }
    if (req.method === 'GET' && url.pathname === '/api/engine/callback') {
      await engine.finishConnection(url.searchParams.get('state'), url.searchParams.get('code'));
      res.writeHead(303, { Location: '/booth/', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' }); return res.end();
    }
    if (req.method === 'POST' && url.pathname === '/api/engine/prepare') {
      owner(req); return json(res, 200, { sets: await engine.prepare() });
    }
    if (req.method === 'POST' && url.pathname === '/api/engine/start') {
      owner(req); const input = await body(req);
      await engine.start(input.setId, input.playerId, input.autoAdvance !== false);
      return json(res, 200, engine.snapshot());
    }
    if (req.method === 'POST' && url.pathname === '/api/engine/command') {
      owner(req); const input = await body(req);
      await engine.command(input.command, input.value); return json(res, 200, engine.snapshot());
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`event: engine\ndata: ${JSON.stringify(engine.snapshot())}\n\n`);
      clients.add(res);
      const keepalive = setInterval(() => res.write(': heartbeat\n\n'), 15000);
      req.on('close', () => { clearInterval(keepalive); clients.delete(res); });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/lease') {
      const { id, takeover } = await body(req);
      if (!/^[a-f0-9-]{36}$/.test(id)) fail('Invalid controller.');
      if (lease && lease.expires > Date.now() && lease.id !== id && !takeover) fail('Another tab controls playback.', 409);
      if (lease?.id !== id) broadcast('owner', { id });
      lease = { id, expires: Date.now() + 12000 };
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/release') {
      if (req.headers['x-booth-owner'] === lease?.id) lease = null;
      return json(res, 200, { ok: true });
    }
    if (req.method === 'PUT' && url.pathname === '/api/lineup') {
      const input = await body(req);
      if (saving) fail('The lineup is being saved. Try again in a moment.', 409);
      if (input.revision !== lineup.revision) fail('The lineup changed in another tab. Your view has been refreshed; try again.', 409);
      if (!Array.isArray(input.sets) || input.sets.length > 200) fail('Maximum 200 sets.');
      const sets = input.sets.map(cleanSet);
      if (new Set(sets.map(s => s.id)).size !== sets.length) fail('Duplicate set IDs.');
      // Reserve the next revision before awaiting disk I/O; simultaneous writes cannot both pass.
      const previous = lineup;
      const next = { revision: lineup.revision + 1, sets };
      saving = true;
      lineup = next;
      try {
        const temp = path.join(dataDir, `lineup-${next.revision}.tmp`);
        await writeFile(temp, JSON.stringify(next, null, 2));
        await rename(temp, path.join(dataDir, 'lineup.json'));
      } catch (error) { lineup = previous; throw error; }
      finally { saving = false; }
      broadcast('lineup', lineup);
      return json(res, 200, lineup);
    }
    if (req.method === 'POST' && url.pathname === '/api/audio') {
      const filename = decodeURIComponent(String(req.headers['x-filename'] || ''));
      const ext = path.extname(filename).toLowerCase();
      if (!['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac', '.webm', '.mp4'].includes(ext)) fail('Choose MP3, WAV, OGG, M4A, AAC, FLAC, WebM, or MP4 audio.');
      const file = `${randomUUID()}${ext}`;
      const destination = path.join(dataDir, 'audio', file);
      let size = 0;
      const limit = new Transform({ transform(chunk, encoding, callback) {
        size += chunk.length;
        callback(size > 1024 ** 3 ? new Error('Files must be smaller than 1 GB.') : null, chunk);
      } });
      try { await pipeline(req, limit, createWriteStream(destination, { flags: 'wx' })); }
      catch (error) { await unlink(destination).catch(() => {}); throw error; }
      if (!size) { await unlink(destination); fail('The audio file is empty.'); }
      return json(res, 201, { file, filename });
    }
    if (['GET', 'HEAD'].includes(req.method) && /^\/audio\/[a-f0-9-]{36}\.[a-z0-9]+$/.test(url.pathname)) {
      return await serveFile(req, res, path.join(dataDir, 'audio', path.basename(url.pathname)));
    }
    const assets = new Set(['/', '/index.html', '/style.css', '/app.mjs', '/core.mjs', '/favicon.svg', '/booth-logo.svg', '/audio-player.mjs', '/sendspin.mjs']);
    if (['GET', 'HEAD'].includes(req.method) && assets.has(url.pathname)) return await serveFile(req, res, path.join(publicDir, url.pathname === '/' ? 'index.html' : url.pathname.slice(1)));
    fail('Not found.', 404);
  } catch (error) {
    if (!res.headersSent) json(res, error.status || (error.code === 'ENOENT' ? 404 : 500), { error: error.status ? error.message : 'The local service could not complete that request.', ...(error.cancelled && { cancelled: true }) });
    else res.end();
  }
});
const audioSockets = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
let currentAudioSocket;
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (url.pathname.startsWith('/booth/')) url.pathname = url.pathname.slice('/booth'.length);
  if (!hosts.has(req.headers.host) || !origins.has(req.headers.origin) || url.pathname !== '/api/engine/audio'
      || !engine.accessToken || !lease || lease.expires < Date.now() || url.searchParams.get('owner') !== lease.id) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy(); return;
  }
  audioSockets.handleUpgrade(req, socket, head, client => {
    const previous = currentAudioSocket; currentAudioSocket = client;
    previous?.close(4000, 'Another Booth page took control');
    const upstream = new WebSocket(engine.baseUrl.replace('http', 'ws') + '/sendspin', { maxPayload: 2 * 1024 * 1024 });
    let authenticated = false, buffered = [], bytes = 0;
    upstream.on('open', () => upstream.send(JSON.stringify({ type: 'auth', token: engine.accessToken })));
    client.on('message', (data, binary) => {
      if (authenticated && upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary });
      else { bytes += data.length; if (bytes > 2 * 1024 * 1024) return client.close(1009); buffered.push([data, binary]); }
    });
    upstream.on('message', (data, binary) => {
      if (!authenticated) {
        try { if (JSON.parse(data.toString()).type !== 'auth_ok') return client.close(4001); }
        catch { return client.close(4001); }
        authenticated = true; for (const [item, isBinary] of buffered) upstream.send(item, { binary: isBinary }); buffered = []; return;
      }
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary });
    });
    upstream.on('error', () => client.close(1011, 'Music Assistant disconnected'));
    upstream.on('close', () => client.close(1011, 'Music Assistant disconnected'));
    client.on('error', () => upstream.close());
    client.on('close', () => { upstream.close(); if (currentAudioSocket === client) {
      currentAudioSocket = null; engine.outputLost().catch(() => {});
    } });
  });
});
server.listen(port, '127.0.0.1', () => console.log(`Trappefest Booth → http://127.0.0.1:${port}/booth/`));
server.on('error', error => { console.error(error.message); process.exitCode = 1; });
function shutdown() { engine.close(); mediaProcess?.kill(); for (const c of clients) c.end(); for (const c of audioSockets.clients) c.terminate(); server.close(() => process.exit()); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
