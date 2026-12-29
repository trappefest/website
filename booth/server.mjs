import http from 'node:http';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename, stat, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spotifyUri, youtubeSource } from './core.mjs';
import { BoothEngine } from './engine.mjs';
import { SpotifyDeck, BrowserDeck } from './decks.mjs';
import { SpotifyApp } from './spotify-app.mjs';
import { MusicAssistant } from './music-assistant.mjs';
import { SpotifyWeb } from './spotify-web.mjs';
import { OfflineLibrary } from './offline.mjs';

import { announcements } from './announcements.mjs';
const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(process.env.BOOTH_DATA_DIR || path.join(root, '.data'));
const intros = announcements(dataDir);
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
lineup.name ??= 'My lineup';
lineup.others ??= [];
let saving = false;
// Spotify sets play in the Spotify app; files and downloaded YouTube audio play
// in the controlling Booth page. Nothing needs the internet on the night.
const spotifyApp = new SpotifyApp();
// Online, Spotify sets start through Spotify's servers so the app stays in the background.
const spotifyWeb = new SpotifyWeb({ dataDir });
await spotifyWeb.init();
spotifyApp.web = spotifyWeb;
const spotifyRedirect = `http://127.0.0.1:${port}/booth/api/spotify/callback`;
const offlineStatus = () => ({ ...library.status(), spotifyWeb: { ...spotifyWeb.state, redirectUri: spotifyRedirect } });
spotifyWeb.onChange = () => broadcast('offline', offlineStatus());
const browserDeck = new BrowserDeck();
const musicAssistant = new MusicAssistant({ dataDir });
await musicAssistant.init();
const engine = new BoothEngine({ announce: intros.play, getLineup: () => lineup, hasController: () => lease && lease.expires > Date.now(),
  decks: { spotify: new SpotifyDeck(spotifyApp), browser: browserDeck },
  library: { tracksFor: set => library.tracksFor(set) } });
const library = new OfflineLibrary({ dataDir, root, getLineup: () => ({ sets: lineup.sets.filter(s => s.source !== 'pause') }), musicAssistant, spotify: spotifyApp,
  isPlaying: () => Boolean(engine.deck || engine.load || engine.locked || engine.waiting || engine.state.phase === 'break'),
  // BOOTH_OFFLINE=1 behaves as if there were no internet: useful for rehearsing the festival.
  tools: process.env.BOOTH_OFFLINE ? { online: async () => false } : {} });
await library.init();
// Find out in the background whether Music Assistant is reachable (only needed while preparing).
musicAssistant.rpc('auth/me').catch(() => {}).finally(() => { library.changed(); library.fillLengths(); });
// Settings that belong to the night rather than to one page (the break between sets).
const settingsFile = path.join(dataDir, 'settings.json');
try { const saved = JSON.parse(await readFile(settingsFile, 'utf8')); if (Number.isInteger(saved.breakSeconds)) engine.state.breakSeconds = saved.breakSeconds; }
catch (error) { if (error.code !== 'ENOENT') console.error('Ignoring unreadable .data/settings.json.'); }
async function saveSettings() {
  await writeFile(`${settingsFile}.tmp`, JSON.stringify({ breakSeconds: engine.state.breakSeconds }, null, 2));
  await rename(`${settingsFile}.tmp`, settingsFile);
}
engine.on('state', state => broadcast('engine', state));
browserDeck.on('deck', deck => broadcast('deck', deck));
library.on('status', () => broadcast('offline', offlineStatus()));
library.on('done', result => broadcast('offline-done', result));
engine.init();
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
  if (set.announce === true && ['spotify','youtube','file','soundcheck'].includes(set.source)) {
    common.announce = true;
    common.introText = String(set.introText || '').trim();
    common.introVolume = Number.isInteger(set.introVolume) ? Math.max(0, Math.min(100, set.introVolume)) : 100;
    // A removed cache file must not block unrelated edits to saved sets.
    const saved = lineup.sets.find(row => row.id === common.id);
    if (saved?.announce && saved.dj === dj && saved.introText === common.introText)
      common.introSeconds = saved.introSeconds;
    else common.introSeconds = intros.info(common).duration;
  }
  if (set.source === 'spotify') {
    const uri = spotifyUri(set.url);
    const finalTrack = set.finalTrack ? spotifyUri(set.finalTrack, 'track') : '';
    if (!uri || (set.finalTrack && !finalTrack)) fail('Use a valid Spotify playlist or final-track link.');
    if (set.shuffle === true && finalTrack) fail('Choose a final track or shuffle, not both.');
    return { ...common, url: uri, finalTrack, ...(set.shuffle === true && { shuffle: true }) };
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
  if (['soundcheck', 'pause', 'pending'].includes(set.source)) return common;
  fail('Unknown source.');
}
const mime = { '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.html': 'text/html', '.css': 'text/css', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.webm': 'audio/webm', '.opus': 'audio/ogg' };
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
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    // The one cross-site request allowed: Spotify sending the browser back after login
    // (a plain page visit, checked against the one-time state Booth issued).
    const spotifyReturn = req.method === 'GET' && url.pathname === '/booth/api/spotify/callback';
    if (req.headers['sec-fetch-site'] === 'cross-site' && !spotifyReturn) fail('Cross-site access denied.', 403);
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
    if (req.method === 'GET' && url.pathname === '/api/bootstrap') {
      return json(res, 200, { token, announcements: process.platform === 'darwin', lineup, engine: engine.snapshot(), offline: offlineStatus(), deck: browserDeck.desired });
    }
    if (req.method === 'POST' && url.pathname === '/api/engine/connect') {
      return json(res, 200, { url: musicAssistant.beginConnection(`http://${req.headers.host}`) });
    }
    if (req.method === 'GET' && url.pathname === '/api/engine/callback') {
      await musicAssistant.finishConnection(url.searchParams.get('state'), url.searchParams.get('code'));
      library.changed(); library.fillLengths();
      res.writeHead(303, { Location: '/booth/', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' }); return res.end();
    }
    if (req.method === 'POST' && url.pathname === '/api/spotify/connect') {
      const input = await body(req); return json(res, 200, { url: spotifyWeb.beginConnection(input.clientId, spotifyRedirect) });
    }
    if (req.method === 'GET' && url.pathname === '/api/spotify/callback') {
      let problem = '';
      try { await spotifyWeb.finishConnection(url.searchParams.get('state'), url.searchParams.get('code'), url.searchParams.get('error')); }
      catch (error) { problem = error.status ? error.message : 'The Spotify connection could not be completed.'; }
      const back = problem ? `/booth/#spotify-error=${encodeURIComponent(problem)}` : '/booth/#spotify-connected';
      // A redirect would carry the "from another site" mark onto the Booth page, which
      // Booth refuses. This page moves on from Booth's own address instead.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
      return res.end(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${back}"><title>Back to The Booth</title><body style="font:16px system-ui;padding:40px;background:#f3efe5;color:#252b25"><p>${problem ? 'Spotify was not connected.' : 'Spotify connected.'} <a href="${back}">Back to The Booth</a></p>`);
    }
    if (req.method === 'POST' && url.pathname === '/api/spotify/disconnect') {
      await spotifyWeb.disconnect(); return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/offline/prepare') {
      owner(req); library.startPrepare(); return json(res, 202, offlineStatus());
    }
    if (req.method === 'POST' && url.pathname === '/api/offline/check') {
      owner(req);
      if (process.env.BOOTH_OFFLINE) fail('Restart without BOOTH_OFFLINE and disconnect Wi-Fi for a real check.', 409);
      await library.startCheck(); return json(res, 202, offlineStatus());
    }
    if (req.method === 'POST' && url.pathname === '/api/offline/cancel') {
      owner(req); library.cancel(); return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/offline/confirm') {
      owner(req);
      const input = await body(req);
      if (saving || input.revision !== lineup.revision) fail('Lineup changed. Try again.', 409);
      await library.confirmOffline(input.setId, input.confirmed);
      return json(res, 200, offlineStatus());
    }
    if (req.method === 'POST' && url.pathname === '/api/offline/open-spotify') {
      const input = await body(req); await library.openInSpotify(String(input.setId || '')); return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/engine/start') {
      owner(req); const input = await body(req);
      if (library.job?.kind === 'check') fail('The offline check is using Spotify. Wait for it, or cancel it.', 409);
      if (saving) fail('Wait for the lineup to save.', 409);
      await engine.start(input.setId, input.autoAdvance !== false, { resume: input.resume === true, volume: Number(input.volume) });
      return json(res, 200, engine.snapshot());
    }
    if (req.method === 'POST' && url.pathname === '/api/engine/command') {
      owner(req); const input = await body(req);
      if (library.job?.kind === 'check') fail('Wait for the offline check or cancel it.', 409);
      if (saving && ['resume','set-next','set-previous'].includes(input.command)) fail('Wait for the lineup to save.', 409);
      await engine.command(input.command, input.value);
      if (input.command === 'break') await saveSettings();
      return json(res, 200, engine.snapshot());
    }
    // The Booth page reports what its audio element is doing.
    if (req.method === 'POST' && url.pathname === '/api/engine/report') {
      owner(req); const input = await body(req);
      const number = value => Number.isFinite(value) && value >= 0 ? value : 0;
      if (!Number.isInteger(input.seq) || !Number.isInteger(input.index) || input.index < 0) fail('Invalid report.');
      browserDeck.receive({ seq: input.seq, index: input.index, position: number(input.position), duration: number(input.duration),
        state: String(input.state || '').slice(0, 20), error: input.error ? String(input.error).slice(0, 200) : null });
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`event: engine\ndata: ${JSON.stringify(engine.snapshot())}\n\n`);
      clients.add(res);
      // Network events keep the controlling page's lease alive even when the
      // browser throttles timers in a background tab during a Spotify set.
      const keepalive = setInterval(() => res.write('event: ping\ndata: {}\n\n'), 4000);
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
      let sets = input.sets.map(cleanSet);
      let { name, others } = lineup;
      const switching = input.switchTo !== undefined || input.create !== undefined;
      if (switching) {
        if (engine.deck || engine.locked || engine.waiting || engine.load || engine.state.phase === 'break' || library.job)
          fail('Finish playback and offline preparation before switching lineups.', 409);
        const target = input.create ?? input.switchTo;
        if (typeof target !== 'string' || !target.trim() || target.length > 60) fail('Choose a lineup name.');
        const saved = [...others, { name, sets: lineup.sets }];
        const found = saved.find(n => n.name === target.trim());
        if (input.create !== undefined && (found || saved.length >= 50)) fail('Choose a unique name. Maximum 50 lineups.');
        if (input.create === undefined && !found) fail('Unknown lineup.');
        name = target.trim();
        sets = found?.sets ?? [];
        others = saved.filter(n => n !== found);
      } else if (others.some(n => n.sets.some(s => sets.some(t => t.id === s.id)))) fail('Set ID belongs to another lineup.');
      if (new Set(sets.map(s => s.id)).size !== sets.length) fail('Duplicate set IDs.');
      // Timed handovers use the current slot as an anchor. Preserve it while
      // still allowing the host to reorder future sets during playback.
      if (!switching && (engine.deck || engine.load || engine.state.phase === 'break')) {
        for (const id of [engine.state.setId, engine.state.loadingSetId].filter(Boolean)) {
          const old = lineup.sets.find(s => s.id === id);
          const updated = sets.find(s => s.id === id);
          if (old && (!updated || JSON.stringify(cleanSet(old)) !== JSON.stringify(updated)))
            fail('Finish this set before editing or removing it.', 409);
        }
      }
      if (library.job) fail('Wait for offline setup to finish or cancel it before editing.', 409);
      const next = { revision: lineup.revision + 1, name, sets, others };
      saving = true;

      try {
        const temp = path.join(dataDir, `lineup-${next.revision}.tmp`);
        await writeFile(temp, JSON.stringify(next, null, 2));
        await rename(temp, path.join(dataDir, 'lineup.json'));
      } finally { saving = false; }
      lineup = next;
      if (switching || (engine.state.phase === 'hold' && !sets.some(s => s.id === engine.state.setId))) engine.resetNight();
      broadcast('lineup', lineup); library.changed(); library.fillLengths();
      return json(res, 200, lineup);
    }
    if (req.method === 'POST' && url.pathname === '/api/announcement') {
      const { key, duration } = await intros.prepare(await body(req));
      return json(res, 200, { url: '/announcements/' + key + '.wav', duration });
    }
    if (['GET','HEAD'].includes(req.method) && /^\/announcements\/[a-f0-9]{64}\.wav$/.test(url.pathname)) {
      return await serveFile(req, res, intros.file(path.basename(url.pathname, '.wav')));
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
    if (['GET', 'HEAD'].includes(req.method) && (/^\/audio\/[a-f0-9-]{36}\.[a-z0-9]+$/.test(url.pathname) || url.pathname === '/audio/booth-soundcheck.wav')) {
      return await serveFile(req, res, path.join(dataDir, 'audio', path.basename(url.pathname)));
    }
    if (['GET', 'HEAD'].includes(req.method) && /^\/stream\/youtube\/[\w-]{11}$/.test(url.pathname)) {
      return await library.stream(req, res, url.pathname.slice('/stream/youtube/'.length));
    }
    if (['GET', 'HEAD'].includes(req.method) && url.pathname.startsWith('/offline/youtube/')) {
      const file = await library.youtubeFile(url.pathname.slice('/offline/youtube/'.length));
      if (!file) fail('Not found.', 404);
      return await serveFile(req, res, file);
    }
    const assets = new Set(['/', '/index.html', '/style.css', '/app.mjs', '/core.mjs', '/favicon.svg', '/booth-logo.svg', '/file-deck.mjs']);
    if (['GET', 'HEAD'].includes(req.method) && assets.has(url.pathname)) return await serveFile(req, res, path.join(publicDir, url.pathname === '/' ? 'index.html' : url.pathname.slice(1)));
    fail('Not found.', 404);
  } catch (error) {
    if (!res.headersSent) json(res, error.status || (error.code === 'ENOENT' ? 404 : 500), { error: error.status ? error.message : 'The local service could not complete that request.', ...(error.cancelled && { cancelled: true }) });
    else res.end();
  }
});
server.listen(port, '127.0.0.1', () => console.log(`Trappefest Booth → http://127.0.0.1:${port}/booth/`));
server.on('error', error => { console.error(error.message); process.exitCode = 1; });
function shutdown() { engine.close(); library.cancel(); for (const c of clients) c.end(); server.close(() => process.exit()); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
