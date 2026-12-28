import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SpotifyWeb } from '../spotify-web.mjs';
import { SpotifyApp } from '../spotify-app.mjs';

const clientId = 'abcdef0123456789abcdef0123456789';
const context = 'spotify:playlist:' + 'p'.repeat(22), track = 't'.repeat(22);
const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });

// Stands in for Spotify's login and Web API.
function fakeSpotify({ devices = [{ id: 'mac', name: 'MacBook Pro', type: 'Computer' }, { id: 'phone', name: 'Phone', type: 'Smartphone' }] } = {}) {
  const calls = []; let expired = false, notActive = false;
  const fetch = async (url, options = {}) => {
    const form = options.body && options.headers?.['Content-Type']?.includes('form') ? Object.fromEntries(new URLSearchParams(options.body)) : null;
    calls.push({ url: String(url), method: options.method || 'GET', form, body: form ? null : options.body && JSON.parse(options.body), auth: options.headers?.Authorization });
    if (String(url).endsWith('/api/token')) return reply(200, { access_token: `access-${calls.length}`, refresh_token: 'refresh-1', expires_in: 3600 });
    if (expired) { expired = false; return reply(401, {}); }
    if (String(url).includes('/me/player/devices')) return reply(200, { devices });
    if (String(url).includes('/me/player/play') && notActive) { notActive = false; return reply(404, { error: { message: 'Device not found' } }); }
    return { ok: true, status: 204, json: async () => null };
  };
  return { fetch, calls, expire: () => { expired = true; }, inactive: () => { notActive = true; } };
}
async function connected(t, spotify = fakeSpotify()) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'booth-spotify-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const web = new SpotifyWeb({ dataDir: dir, fetch: spotify.fetch, name: async () => 'MacBook Pro', openApp: async () => {} });
  await web.init();
  const login = new URL(web.beginConnection(clientId, 'http://127.0.0.1:4317/booth/api/spotify/callback'));
  await web.finishConnection(login.searchParams.get('state'), 'one-time-code');
  return { dir, web, spotify, login };
}

test('Connect Spotify uses a PKCE login and keeps only the client ID and refresh token, privately', async t => {
  const { dir, web, spotify, login } = await connected(t);
  assert.throws(() => web.beginConnection('not-an-id', 'x'), /Client ID/);
  assert.equal(login.origin + login.pathname, 'https://accounts.spotify.com/authorize');
  assert.equal(login.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(login.searchParams.get('scope'), 'user-read-playback-state user-modify-playback-state');
  const exchange = spotify.calls.find(c => c.form?.grant_type === 'authorization_code');
  assert.equal(exchange.form.code, 'one-time-code'); assert.ok(exchange.form.code_verifier.length > 40); assert.equal(exchange.form.client_secret, undefined);
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'spotify.json'), 'utf8')), { clientId, refreshToken: 'refresh-1' });
  assert.equal((await stat(path.join(dir, 'spotify.json'))).mode & 0o777, 0o600);
  assert.equal(web.state.connected, true);
  await assert.rejects(web.finishConnection('wrong-state', 'code'), /expired/);
});

test('a remote start plays the set on this Mac’s Spotify app, at the right track and position', async t => {
  const { web, spotify } = await connected(t);
  await web.play({ context, trackId: track, position: 12.5 });
  const play = spotify.calls.find(c => c.url.includes('/me/player/play'));
  assert.equal(play.method, 'PUT'); assert.match(play.url, /device_id=mac$/);
  assert.deepEqual(play.body, { context_uri: context, offset: { uri: `spotify:track:${track}` }, position_ms: 12500 });
  // An expired login is renewed once; a device that is not active yet is made active first.
  spotify.expire(); spotify.inactive();
  await web.play({ context, trackId: track });
  assert.ok(spotify.calls.filter(c => c.form?.grant_type === 'refresh_token').length >= 1);
  assert.ok(spotify.calls.some(c => c.url.endsWith('/me/player') && c.body?.device_ids?.[0] === 'mac'));
});

test('the Spotify app starts sets remotely when connected, and through the app when that fails', async t => {
  const { web } = await connected(t);
  const scripts = [];
  const app = new SpotifyApp(async script => { scripts.push(script); return ''; }, undefined, { front: async () => '/Applications/Google Chrome.app', reopen: async () => {}, log: () => {}, watchFor: 10 });
  app.web = web;
  assert.deepEqual(await app.play(track, context, 30), { positioned: true });
  assert.ok(!scripts.some(s => s.includes('play track')), 'no AppleScript start, so no Spotify window');
  web.play = async () => { throw new Error('Spotify could not be reached.'); }; // Offline.
  assert.deepEqual(await app.play(track, context, 30), { positioned: false });
  assert.ok(scripts.some(s => s.includes('play track')));
});

test('without a Spotify app visible to Spotify’s servers, the remote start fails clearly', async t => {
  const { web } = await connected(t, fakeSpotify({ devices: [] }));
  // The real lookup retries for ~10 seconds while the app starts; no waiting in tests.
  const realTimeout = global.setTimeout; global.setTimeout = (fn) => realTimeout(fn, 0);
  t.after(() => { global.setTimeout = realTimeout; });
  await assert.rejects(web.play({ context, trackId: track }), /cannot see the Spotify app/);
  assert.match(web.state.lastError, /cannot see the Spotify app/);
});

test('a set never starts on another computer: only this Mac’s exact, unique name counts', async t => {
  const realTimeout = global.setTimeout; global.setTimeout = (fn) => realTimeout(fn, 0);
  t.after(() => { global.setTimeout = realTimeout; });
  // Only another computer is listed (this Mac's app has not appeared yet).
  const other = fakeSpotify({ devices: [{ id: 'home', name: 'Home iMac', type: 'Computer' }] });
  const { web } = await connected(t, other);
  await assert.rejects(web.play({ context, trackId: track }), /cannot see the Spotify app/);
  assert.ok(!other.calls.some(c => c.url.includes('/me/player/play')), 'nothing started on the other computer');
  // Two computers share this Mac's name: Booth cannot tell which is which.
  const twins = fakeSpotify({ devices: [{ id: 'mac', name: 'MacBook Pro', type: 'Computer' }, { id: 'twin', name: 'MacBook Pro', type: 'Computer' }] });
  const second = await connected(t, twins);
  await assert.rejects(second.web.play({ context, trackId: track }), /More than one computer/);
  assert.ok(!twins.calls.some(c => c.url.includes('/me/player/play')));
});

test('playlist metadata follows pages and respects a final track', async () => {
  const web = new SpotifyWeb({dataDir: '.'});
  web.api = async (_, route) => {
    const offset = Number(route.split('offset=')[1]);
    return { total: 2, offset, items: [{item: {type: 'track', id: offset ? track : 'a'.repeat(22), name: 'Title', duration_ms: 93000}}] };
  };
  const saved = await web.playlistTracks({url: context, finalTrack: 'spotify:track:' + track});
  assert.deepEqual(saved.map(t => t.id), ['a'.repeat(22), track]);
  assert.equal(saved[0].duration, 93);
  web.api = async () => ({items: [], total: 3, offset: 0});
  await assert.rejects(web.playlistTracks({url:context}), /incomplete/);
});
