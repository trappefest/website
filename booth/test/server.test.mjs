import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { randomUUID } from 'node:crypto';

async function availablePort() {
  const server = net.createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port;
}
async function until(check, timeout = 7000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await check()) return; await new Promise(r => setTimeout(r, 40)); }
  throw new Error('Timed out waiting for expected state.');
}

test('companion persists a mixed lineup, streams ranges and protects local commands', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'booth-test-'));
  const port = await availablePort();
  const process = spawn(globalThis.process.execPath, ['server.mjs'], { cwd: new URL('..', import.meta.url), env: { ...globalThis.process.env, PORT: String(port), BOOTH_DATA_DIR: dataDir, BOOTH_OFFLINE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    process.kill('SIGTERM'); await once(process, 'exit');
    await rm(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  await until(async () => { try { return (await fetch(`${base}/api/bootstrap`)).ok; } catch { return false; } });
  const boot = await (await fetch(`${base}/api/bootstrap`)).json();
  assert.deepEqual(Object.keys(boot).sort(), ['announcements', 'deck', 'engine', 'lineup', 'offline', 'token']);
  const owner = randomUUID();
  const headers = { 'Content-Type': 'application/json', 'X-Booth-Token': boot.token, 'X-Booth-Owner': owner };
  const request = (url, method, value, extra = {}) => fetch(base + url, { method, headers: { ...headers, ...extra }, body: value === undefined ? undefined : JSON.stringify(value) });
  assert.equal((await fetch(base + '/')).status, 200);
  assert.match(await (await fetch(base + '/')).text(), /href="booth\/"/);
  assert.equal(boot.announcements, globalThis.process.platform === 'darwin');
  assert.equal((await fetch(base + '/api/announcement', { method: 'POST' })).status, 403);
  assert.equal((await request('/api/announcement', 'POST', { dj: '[[slnc 500]]' })).status, 400);
  const canonical = await fetch(base + '/booth', { redirect: 'manual' });
  assert.equal(canonical.status, 308); assert.equal(canonical.headers.get('Location'), '/booth/');
  const page = await (await fetch(base + '/booth/')).text();
  assert.match(page, /src="\.\/app\.mjs"/); assert.match(page, /href="\.\/style\.css"/);
  for (const asset of ['app.mjs', 'style.css', 'core.mjs', 'file-deck.mjs', 'booth-logo.svg']) {
    const response = await fetch(base + '/booth/' + asset);
    assert.equal(response.status, 200, asset); await response.arrayBuffer();
  }
  assert.equal((await fetch(base + '/booth/api/bootstrap')).status, 200);
  assert.equal((await fetch(base + '/booth/server.mjs')).status, 404);
  assert.equal((await fetch(base + '/booth/.data/music-assistant.json')).status, 404);
  assert.equal((await fetch(base + '/booth/music-assistant-trial/.data/music-assistant-before-lan.tar')).status, 404);
  const connection = await (await request('/booth/api/engine/connect', 'POST', {})).json();
  assert.equal(new URL(new URL(connection.url).searchParams.get('return_url')).pathname, '/booth/api/engine/callback');
  assert.equal((await fetch(base + '/api/bootstrap', { headers: { Origin: 'https://evil.test' } })).status, 403);
  const badHostStatus = await new Promise((resolve, reject) => {
    http.get(base + '/api/bootstrap', { headers: { Host: 'evil.test' } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject);
  });
  assert.equal(badHostStatus, 403);
  assert.equal((await fetch(base + '/api/lease', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await request('/api/engine/command', 'POST', { command: 'pause' })).status, 409);
  assert.equal((await request('/api/lease', 'POST', { id: owner })).status, 200);
  assert.equal((await request('/api/lease', 'POST', { id: randomUUID() })).status, 409);
  const upload = await fetch(base + '/api/audio', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream', 'X-Filename': 'mix.mp3' }, body: Buffer.from('0123456789') });
  assert.equal(upload.status, 201); const file = await upload.json();
  assert.equal((await fetch(base + '/api/audio', { method: 'POST', headers: { ...headers, 'X-Filename': 'mix.html' }, body: '<script>' })).status, 400);
  const range = await fetch(base + '/audio/' + file.file, { headers: { Range: 'bytes=3-6' } });
  assert.equal(range.status, 206); assert.equal(range.headers.get('content-range'), 'bytes 3-6/10'); assert.equal(await range.text(), '3456');
  assert.equal((await fetch(base + '/audio/' + file.file, { headers: { Range: 'bytes=99-' } })).status, 416);
  assert.equal((await fetch(base + '/.data/lineup.json')).status, 404);
  assert.equal((await fetch(base + '/booth/audio/booth-soundcheck.wav')).status, 200);
  for (const outside of ['/offline/youtube/..%2Flineup.json', '/offline/youtube/../offline.json', '/offline/youtube/missingvid1.m4a', '/booth/offline/youtube/abc.html']) {
    assert.equal((await fetch(base + outside)).status, 404, outside);
  }
  const sets = [
    { id: randomUUID(), dj: '<DJ>', title: 'Sunset', source: 'spotify', url: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M', finalTrack: '' },
    { id: randomUUID(), dj: 'YouTube DJ', title: '', source: 'youtube', url: 'https://music.youtube.com/playlist?list=PLabcdefghijklmno' },
    { id: randomUUID(), dj: 'Mix DJ', title: '', source: 'file', ...file },
  ];
  assert.equal((await request('/api/lineup', 'PUT', { revision: 0, sets })).status, 200);
  assert.equal((await request('/api/lineup', 'PUT', { revision: 0, sets: [] })).status, 409);
  const saved = JSON.parse(await readFile(path.join(dataDir, 'lineup.json'), 'utf8'));
  assert.equal(saved.sets.length, 3); assert.equal(saved.sets[0].dj, '<DJ>');
  assert.equal((await request('/api/lineup', 'PUT', { revision: 1, sets: sets.toReversed() })).status, 200);
  const saveNight = async change => (await request('/api/lineup', 'PUT', { sets: [], ...change })).json();
  const second = await saveNight({ revision: 2, create: '31 December' });
  assert.deepEqual(second.sets, []);
  assert.equal(second.others[0].sets.length, 3);
  const pause = { id: randomUUID(), dj: 'Midnight', title: '', source: 'pause' };
  await saveNight({ revision: 3, sets: [pause] });
  const first = await saveNight({ revision: 4, switchTo: 'My lineup' });
  assert.equal(first.sets.length, 3);
  assert.deepEqual(first.others[0].sets, [pause]);
  assert.deepEqual(JSON.parse(await readFile(path.join(dataDir, 'lineup.json'), 'utf8')), first);
  const idle = await request('/api/engine/command', 'POST', { command: 'pause' });
  assert.equal(idle.status, 502); assert.match((await idle.json()).error, /Start a DJ set first/);
  assert.equal(boot.offline.spotifyWeb.redirectUri, `http://127.0.0.1:${port}/booth/api/spotify/callback`);
  assert.equal(boot.offline.spotifyWeb.connected, false);
  assert.equal((await fetch(base + '/api/spotify/connect', { method: 'POST', body: '{}' })).status, 403, 'needs the page token');
  const login = await (await request('/api/spotify/connect', 'POST', { clientId: 'abcdef0123456789abcdef0123456789' })).json();
  assert.match(login.url, /^https:\/\/accounts\.spotify\.com\/authorize\?/);
  // Spotify sends the browser back from its own site: allowed for this one page only, and checked.
  const back = await fetch(base + '/booth/api/spotify/callback?state=forged&code=x', { redirect: 'manual', headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(back.status, 200);
  assert.match(await back.text(), /http-equiv="refresh" content="0;url=\/booth\/#spotify-error=/, 'moves on from Booth’s own address');
  assert.equal((await fetch(base + '/api/bootstrap', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  for (const legacy of ['/api/spotify', '/api/soloist/start', '/api/engine/prepare']) assert.equal((await request(legacy, 'POST', {})).status, 404, legacy);
  assert.equal((await request('/api/engine/report', 'POST', { seq: 'x', index: 0 })).status, 400);
  assert.equal((await request('/api/engine/report', 'POST', { seq: 1, index: 0, position: 1, state: 'playing' })).status, 200);
  assert.equal((await request('/api/engine/report', 'POST', { seq: 1, index: 0 }, { 'X-Booth-Owner': randomUUID() })).status, 409);
  const notPrepared = await request('/api/engine/start', 'POST', { setId: sets[1].id });
  assert.equal(notPrepared.status, 502); assert.match((await notPrepared.json()).error, /not downloaded, and this laptop is offline/);
  const prepared = await (await fetch(base + '/api/bootstrap')).json();
  assert.equal(prepared.offline.sets[sets[1].id].label, 'PLAYS ONLINE');
  assert.equal(prepared.offline.sets[sets[2].id].ready, true);
  const rehearsal = await request('/api/offline/check', 'POST', {});
  assert.equal(rehearsal.status, 409);
  assert.match((await rehearsal.json()).error, /BOOTH_OFFLINE/);
  assert.equal((await request('/api/engine/start', 'POST', { setId: sets[2].id })).status, 200);
  const removePlaying = await request('/api/lineup', 'PUT', { revision: first.revision, sets: sets.slice(0, 2) });
  assert.equal(removePlaying.status, 409);
  assert.deepEqual(JSON.parse(await readFile(path.join(dataDir, 'lineup.json'), 'utf8')), first);
  const abortEvents = new AbortController();
  const events = await fetch(base + '/api/events', { signal: abortEvents.signal });
  let received = '';
  for await (const chunk of events.body) { received += new TextDecoder().decode(chunk); if (received.includes('\n\n')) break; }
  assert.match(received, /^event: engine\n/); abortEvents.abort();
});
