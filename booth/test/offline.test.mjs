import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, rm, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { OfflineLibrary } from '../offline.mjs';
import { MusicAssistant } from '../music-assistant.mjs';

const spotifyIds = ['a', 'b', 'c'].map(letter => letter.repeat(22));
const sets = [
  { id: 'spotify-set', dj: 'Spotify DJ', source: 'spotify', url: 'spotify:playlist:' + 'p'.repeat(22), finalTrack: '' },
  { id: 'youtube-set', dj: 'YouTube DJ', source: 'youtube', url: 'https://www.youtube.com/playlist?list=PLabcdefghijklmno' },
  { id: 'file-set', dj: 'File DJ', source: 'file', file: '11111111-1111-1111-1111-111111111111.mp3', filename: 'mix.mp3' },
];
// A stand-in for yt-dlp: lists three videos (one private) and "downloads"
// all but one of the public ones.
const FAKE_YTDLP = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--flat-playlist')) {
  console.log(JSON.stringify({ entries: [
    { id: 'okokokokok1', title: 'First', duration: 60 },
    { id: 'privateVid1', title: 'Hidden', duration: 0, availability: 'private' },
    { id: 'brokenVid01', title: 'Broken', duration: 90 },
  ] }));
  process.exit(0);
}
const id = args.at(-1).split('v=')[1];
if (args.includes('--dump-single-json')) { // Looking up a stream address.
  if (id === 'brokenVid01') process.exit(1);
  console.log(JSON.stringify({ url: process.env.FAKE_STREAM_URL + '/' + id + '?expire=' + (Math.floor(Date.now() / 1000) + 3600), ext: 'm4a', available_at: Math.floor(Date.now() / 1000), http_headers: { 'User-Agent': 'fake-browser' } }));
  process.exit(0);
}
if (id === 'brokenVid01') { console.error('ERROR: [youtube] brokenVid01: Video unavailable. This video has been removed'); process.exit(1); }
const out = args[args.indexOf('-o') + 1].replace('%(id)s', id).replace('%(ext)s', 'm4a');
require('fs').writeFileSync(out, 'audio');
console.log(out);
`;

async function fixture(t, { online = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'booth-offline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'audio'));
  await writeFile(path.join(dir, 'audio', sets[2].file), 'mix');
  const ytdlp = path.join(dir, 'fake-yt-dlp.cjs'); await writeFile(ytdlp, FAKE_YTDLP); await chmod(ytdlp, 0o755);
  const musicAssistant = new MusicAssistant({ dataDir: dir, rpc: async (command) => {
    if (command === 'music/item_by_uri') return { item_id: 'playlist', provider: 'spotify--test' };
    return [
      { item_id: spotifyIds[0], name: 'One', duration: 100, provider_mappings: [{ provider_domain: 'spotify', item_id: spotifyIds[0] }] },
      { item_id: spotifyIds[1], name: 'Two', duration: 100 },
      { item_id: spotifyIds[2], name: 'Gone', duration: 100, available: false },
      { item_id: 'local-file', name: 'A local file', duration: 100 },
    ];
  } });
  const app = { calls: [], now: null, volumeLevel: 60 };
  app.volume = async () => app.volumeLevel;
  app.setup = async volume => app.calls.push(['setup', volume]);
  app.setVolume = async volume => app.calls.push(['setVolume', volume]);
  app.pause = async () => app.calls.push(['pause']);
  app.open = async uri => app.calls.push(['open', uri]);
  // Track "Two" is not downloaded: offline, Spotify jumps straight past it.
  app.play = async id => { app.calls.push(['play', id]); app.now = { id: id === spotifyIds[1] ? spotifyIds[2] : id, at: Date.now() }; };
  app.status = async () => ({ running: true, state: 'playing', id: app.now.id, position: (Date.now() - app.now.at) / 1000 });
  const library = new OfflineLibrary({ dataDir: dir, root: dir, getLineup: () => ({ sets }), musicAssistant, spotify: app,
    tools: { ytdlp, ffprobe: path.join(dir, 'no-ffprobe'), online: async () => online } });
  await library.init();
  return { dir, library, app };
}
const finished = library => once(library, 'done').then(([result]) => result);

test('before preparing, nothing that needs the internet can play, and the rows say why', async t => {
  const { library } = await fixture(t);
  const status = library.status();
  assert.equal(status.sets['spotify-set'].label, 'PLAYS ONLINE');
  assert.equal(status.sets['youtube-set'].label, 'PLAYS ONLINE');
  assert.equal(status.sets['file-set'].ready, true);
  const unreachable = library.musicAssistant.rpcOverride;
  library.musicAssistant.rpcOverride = async () => { throw new Error('Music Assistant is not running.'); };
  await assert.rejects(library.tracksFor(sets[0]), /track list is not saved yet, and it could not be read now \(Music Assistant is not running\)/);
  library.musicAssistant.rpcOverride = unreachable;
  await assert.rejects(library.tracksFor(sets[1]), /not downloaded, and this laptop is offline/);
  assert.deepEqual((await library.tracksFor(sets[2])).tracks.map(t => t.url), ['audio/' + sets[2].file]);
});

test('Prepare offline saves Spotify track lists and downloads YouTube audio, listing what it could not get', async t => {
  const { dir, library } = await fixture(t);
  const done = finished(library);
  library.startPrepare();
  const result = await done;
  assert.equal(result.problems.length, 1); assert.match(result.problems[0], /YouTube DJ: 1 of 2 videos could not be downloaded: “Broken” \(YouTube said: Video unavailable. This video has been removed\)/);
  const spotify = await library.tracksFor(sets[0]);
  assert.deepEqual(spotify.tracks.map(t => t.spotifyId), spotifyIds.slice(0, 2));
  assert.deepEqual(spotify.unavailable.map(u => u.name), ['Gone', 'A local file']);
  assert.equal(spotify.context, sets[0].url);
  const youtube = await library.tracksFor(sets[1]);
  assert.deepEqual(youtube.tracks.map(t => t.url), ['offline/youtube/okokokokok1.m4a']);
  assert.deepEqual(youtube.unavailable.map(u => [u.name, u.reason]), [['Hidden', 'private, deleted or without a fixed length'], ['Broken', 'it was not downloaded']]);
  const status = library.status();
  assert.equal(status.sets['youtube-set'].label, 'PLAYS ONLINE · 1 OF 2 DOWNLOADED');
  assert.equal(status.sets['spotify-set'].label, 'TRACK LIST SAVED · CHECK OFFLINE');
  assert.ok(JSON.parse(await readFile(path.join(dir, 'offline.json'), 'utf8')).sets['spotify-set'].tracks);
  // A changed link makes the saved list stale rather than silently wrong.
  assert.equal(library.manifest({ ...sets[0], url: 'spotify:playlist:' + 'q'.repeat(22) }), null);
});

test('Check offline refuses while online, then finds Spotify tracks that are not downloaded', async t => {
  const online = await fixture(t, { online: true });
  await assert.rejects(online.library.startCheck(), /Turn off Wi-Fi first/);
  const { library, app } = await fixture(t);
  let done = finished(library); library.startPrepare(); await done;
  done = finished(library); await library.startCheck(); const result = await done;
  assert.deepEqual(result.problems.filter(p => p.startsWith('Spotify DJ')), ['Spotify DJ: 1 track not downloaded in Spotify']);
  assert.ok(result.problems.some(p => p.startsWith('YouTube DJ')));
  assert.deepEqual(app.calls[0], ['setup', 0], 'checks at volume 0');
  assert.deepEqual(app.calls.at(-1), ['setVolume', 60], 'and puts the volume back');
  const spotify = await library.tracksFor(sets[0]);
  assert.deepEqual(spotify.tracks.map(t => t.name), ['One']);
  assert.equal(spotify.unavailable.find(u => u.name === 'Two').reason, 'it is not downloaded in Spotify');
  assert.equal(library.status().sets['spotify-set'].label, '1 NOT DOWNLOADED IN SPOTIFY');
});

test('a cancelled job stops and reports that it was cancelled', async t => {
  const { library } = await fixture(t);
  const done = finished(library); library.startPrepare(); library.cancel();
  assert.equal((await done).cancelled, true); assert.equal(library.job, null);
  const again = finished(library); library.startPrepare();
  assert.throws(() => library.startPrepare(), /still running/);
  library.cancel(); await again;
});

test('online, a Spotify set that was never prepared reads and saves its track list when it starts', async t => {
  const { library } = await fixture(t);
  const spotify = await library.tracksFor(sets[0]);
  assert.deepEqual(spotify.tracks.map(t => t.name), ['One', 'Two']);
  assert.equal(library.status().sets['spotify-set'].label, 'TRACK LIST SAVED · CHECK OFFLINE');
});

test('online, YouTube needs no preparing: downloaded tracks play from the laptop and the rest streams', async t => {
  const { library } = await fixture(t, { online: true });
  const fresh = await library.tracksFor(sets[1]);
  assert.deepEqual(fresh.tracks.map(t => t.url), ['stream/youtube/okokokokok1', 'stream/youtube/brokenVid01']);
  assert.deepEqual(fresh.unavailable.map(u => u.name), ['Hidden']);
  library.files.set('okokokokok1', 'okokokokok1.m4a');
  assert.deepEqual((await library.tracksFor(sets[1])).tracks.map(t => t.url), ['offline/youtube/okokokokok1.m4a', 'stream/youtube/brokenVid01']);
  library.onlineCheck = { at: Date.now(), value: false }; // Internet gone: only what was downloaded plays.
  const offline = await library.tracksFor(sets[1]);
  assert.deepEqual(offline.tracks.map(t => t.url), ['offline/youtube/okokokokok1.m4a']);
  assert.equal(offline.unavailable.at(-1).reason, 'it was not downloaded');
});

test('the YouTube stream passes byte ranges through and looks up an expired address again', async t => {
  const { library } = await fixture(t, { online: true });
  const seen = []; let refuseNext = true;
  const upstream = http.createServer((req, res) => {
    seen.push({ url: req.url, range: req.headers.range, agent: req.headers['user-agent'] });
    if (refuseNext) { refuseNext = false; res.writeHead(403); return res.end(); }
    res.writeHead(206, { 'Content-Type': 'video/whatever', 'Content-Range': 'bytes 2-5/10', 'Content-Length': '4' }); res.end('2345');
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  process.env.FAKE_STREAM_URL = `http://127.0.0.1:${upstream.address().port}`;
  const booth = http.createServer((req, res) => library.stream(req, res, 'okokokokok1').catch(error => { res.writeHead(502); res.end(error.message); }));
  booth.listen(0, '127.0.0.1'); await once(booth, 'listening');
  t.after(() => { upstream.close(); booth.close(); delete process.env.FAKE_STREAM_URL; });
  const response = await fetch(`http://127.0.0.1:${booth.address().port}/`, { headers: { Range: 'bytes=2-5' } });
  assert.equal(response.status, 206); assert.equal(await response.text(), '2345');
  assert.equal(response.headers.get('content-range'), 'bytes 2-5/10'); assert.equal(response.headers.get('content-type'), 'audio/mp4');
  assert.equal(seen.length, 2, 'refused once, then looked up again');
  assert.ok(seen.every(r => r.range === 'bytes=2-5' && r.agent === 'fake-browser'));
  await assert.rejects(library.resolveStream('brokenVid01'), /YouTube did not provide this audio/);
});

test('a marked final Spotify track cuts the saved list', async () => {
  const ma = new MusicAssistant({ rpc: async command => command === 'music/item_by_uri' ? { item_id: 'p', provider: 's' }
    : spotifyIds.map((id, i) => ({ item_id: id, name: `T${i}`, duration: 100 })) });
  const set = { ...sets[0], finalTrack: `spotify:track:${spotifyIds[1]}` };
  assert.deepEqual((await ma.playlistTracks(set)).map(t => t.id), spotifyIds.slice(0, 2));
  await assert.rejects(ma.playlistTracks({ ...set, finalTrack: `spotify:track:${'z'.repeat(22)}` }), /final Spotify track is not in this playlist/);
});

test('set lengths for start times: known from saved lists, and learned in the background', async t => {
  const { library } = await fixture(t, { online: true });
  assert.equal(library.status().sets['spotify-set'].duration, null);
  await library.fillLengths();
  const status = library.status().sets;
  assert.equal(status['spotify-set'].duration, 200, 'the two playable tracks, not the unavailable one');
  assert.equal(status['youtube-set'].duration, 150, 'the two public videos');
  assert.equal(status['file-set'].duration, null, 'no ffprobe in this test, so the file length stays unknown');
});

test('Check offline does not pass a track when Spotify keeps playing something unrelated', async t => {
  const { library, app } = await fixture(t);
  const unrelated = 'z'.repeat(22);
  app.now = { id: unrelated, at: Date.now() - 60000 }; // Something else, already playing.
  app.play = async () => {}; // The requested track never starts.
  const ids = new Set(spotifyIds);
  assert.equal(await library.spotifyPlays(spotifyIds[0], sets[0].url, ids), false);
  // Spotify's other release of the same song, starting fresh, still counts.
  app.play = async () => { app.now = { id: 'r'.repeat(22), at: Date.now() }; };
  assert.equal(await library.spotifyPlays(spotifyIds[0], sets[0].url, ids), true);
});

test('an unreadable file and a playlist with nothing playable are never READY OFFLINE', async t => {
  const { library } = await fixture(t);
  library.data.sets['file-set'] = { sourceKey: JSON.stringify(['file', undefined, sets[2].file, undefined]), error: 'the audio file cannot be read' };
  assert.equal(library.status().sets['file-set'].label, 'NEEDS A LOOK'); assert.equal(library.status().sets['file-set'].ready, false);
  library.data.sets['youtube-set'] = { sourceKey: JSON.stringify(['youtube', sets[1].url, undefined, undefined]), tracks: [{ id: null, name: 'Gone', available: false, reason: 'private' }] };
  assert.equal(library.status().sets['youtube-set'].label, 'NOTHING PLAYABLE'); assert.equal(library.status().sets['youtube-set'].ready, false);
});

test('saves that overlap are written one after another, ending with the latest data', async t => {
  const { dir, library } = await fixture(t);
  library.data.sets.a = { n: 1 }; const first = library.save();
  library.data.sets.a = { n: 2 }; const second = library.save();
  library.data.sets.a = { n: 3 };
  await Promise.all([first, second, library.save()]);
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'offline.json'), 'utf8')).sets.a, { n: 3 });
});

test('Spotify Web can prepare without Music Assistant. Host confirmation follows only the same tracks', async t => {
  const { library, app } = await fixture(t);
  library.musicAssistant.state.connected = false;
  const items = [{ id: spotifyIds[0], name: 'One', available: true, duration: 120 }];
  app.web = {state: {connected: true}, playlistTracks: async () => [...items]};
  const set = sets[0];
  await library.prepareSpotify(set);
  assert.equal(library.readiness(set).saved, true);
  assert.equal(library.readiness(set).ready, false);
  await library.confirmOffline(set.id, true);
  await library.prepareSpotify(set);
  assert.equal(library.readiness(set).confirmed, true);
  await library.confirmOffline(set.id, false);
  assert.equal(library.readiness(set).ready, false);
  await library.confirmOffline(set.id, true);
  items.push({...items[0], id:spotifyIds[1]});
  await library.prepareSpotify(set);
  assert.equal(library.readiness(set).ready, false);
  library.manifest(set).check = { missing: [spotifyIds[0]] };
  await assert.rejects(library.confirmOffline(set.id, true));
});

test('offline verification is invalidated when a track becomes playable again', async t => {
  const { library } = await fixture(t);
  const set = sets[0];
  await library.prepareSpotify(set);
  const entry = library.manifest(set);
  entry.check = { missing: [] };
  entry.tracks[0].available = false;
  await library.prepareSpotify(set);
  assert.equal(library.readiness(set).ready, false);
});

test('the online probe must not let a new playback session race an offline check', async t => {
  const { library, app } = await fixture(t);
  let active = false;
  library.isPlaying = () => active;
  library.tools.online = async () => { active = true; return false; };
  await assert.rejects(library.startCheck(), /Stop playback/);
  assert.equal(library.job, null);
  assert.deepEqual(app.calls, []);
});

test('an interrupted mute still restores Spotify volume', async t => {
  const { library, app } = await fixture(t);
  await library.prepareSpotify(sets[0]);
  app.setup = async () => { throw new Error('Spotify unavailable'); };
  await assert.rejects(library.checkAll(new AbortController().signal), /Spotify unavailable/);
  assert.deepEqual(app.calls.at(-1), ['setVolume', 60]);
});
