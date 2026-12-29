import test from 'node:test';
import assert from 'node:assert/strict';
import { BoothEngine } from '../engine.mjs';

const track = (name, duration = 20) => ({ name, duration, url: `audio/${name}.mp3`, spotifyId: name });

// Plays whatever it is told and reports exactly what a test sets.
class FakeDeck {
  constructor(name) { this.name = name; this.calls = []; this.now = null; this.passed = []; }
  async begin({ tracks, index = 0, position = 0, volume }) {
    this.calls.push(['begin', tracks.map(t => t.name), index, position, volume]);
    this.tracks = tracks; this.now = { index, position, state: 'playing' };
  }
  async startTrack(index, position = 0) { this.calls.push(['startTrack', index, position]); this.now = { index, position, state: 'playing' }; }
  async pause() { this.calls.push(['pause']); if (this.now) this.now.state = 'paused'; }
  async resume() { this.calls.push(['resume']); if (this.now) this.now.state = 'playing'; }
  async seek(position) { this.calls.push(['seek', position]); this.now.position = position; }
  async stop() { this.calls.push(['stop']); this.now = null; }
  async setVolume(volume) { this.calls.push(['volume', volume]); }
  async status() {
    if (this.gate) await this.gate;
    const passed = this.passed.splice(0);
    return { ...this.now, duration: this.tracks[this.now.index].duration, passed, ...this.extra };
  }
  end() { // The deck played to the end of the set.
    const last = this.tracks.length - 1;
    this.now = { index: last, position: this.tracks[last].duration, state: 'ended' };
  }
}

function fixture({ lists } = {}) {
  const sets = [
    { id: 'spotify-set', dj: 'Spotify DJ', source: 'spotify', url: 'spotify:playlist:1234567890123456789012' },
    { id: 'youtube-set', dj: 'YouTube DJ', source: 'youtube', url: 'https://www.youtube.com/watch?v=4YeNC-CXQiQ' },
    { id: 'file-set', dj: 'File DJ', source: 'file', file: 'mix.mp3' },
  ];
  let lineup = { sets }, controller = true;
  const spotify = new FakeDeck('spotify'), browser = new FakeDeck('browser');
  const tracks = { 'spotify-set': [track('first'), track('last')], 'youtube-set': [track('youtube-audio', 40)], 'file-set': [track('local-file', 30)], ...lists };
  const library = {
    unavailable: {},
    tracksFor: async set => {
      if (library.override) return library.override(set);
      return { tracks: tracks[set.id], unavailable: library.unavailable[set.id] || [], context: set.url };
    },
  };
  const engine = new BoothEngine({ getLineup: () => lineup, hasController: () => controller, library, decks: { spotify, browser } });
  const deckOf = () => engine.deck;
  return { engine, sets, spotify, browser, library, deckOf,
    reorder: next => { lineup = { sets: next }; }, disconnect: () => { controller = false; } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) { for (let i = 0; i < 200 && !check(); i++) await tick(); assert.ok(check(), 'expected state was not reached'); }

test('Spotify sets play in the Spotify app; files and YouTube play on the page', async () => {
  const f = fixture(); await f.engine.start('spotify-set', true, { volume: 30 });
  assert.equal(f.engine.deck, f.spotify); assert.equal(f.engine.state.deck, 'spotify');
  assert.deepEqual(f.spotify.calls[0], ['begin', ['first', 'last'], 0, 0, 30]);
  await f.engine.command('set-next');
  assert.equal(f.engine.deck, f.browser); assert.equal(f.engine.state.deck, 'browser');
  assert.deepEqual(f.spotify.calls.at(-1), ['stop']);
});

test('the end of a set advances exactly once to the next DJ in the current running order', async () => {
  const f = fixture(); await f.engine.start('spotify-set'); await f.engine.poll();
  f.reorder([f.sets[0], f.sets[2], f.sets[1]]);
  f.spotify.end(); await f.engine.poll();
  assert.equal(f.engine.state.setId, 'file-set');
  await f.engine.poll();
  assert.equal(f.browser.calls.filter(c => c[0] === 'begin').length, 1);
  assert.deepEqual(f.engine.state.completed, ['spotify-set']);
});

test('exact-end seeks advance tracks, then the DJ boundary; auto-off stops at that boundary', async () => {
  const f = fixture(); await f.engine.start('spotify-set', false);
  await f.engine.command('seek', 20);
  assert.equal(f.engine.state.trackIndex, 1); assert.equal(f.engine.state.setId, 'spotify-set');
  await f.engine.command('seek', 20);
  assert.equal(f.engine.state.phase, 'finished'); assert.equal(f.engine.state.setId, 'spotify-set');
  assert.ok(!f.spotify.calls.some(c => c[0] === 'seek'));
  await f.engine.command('set-next'); assert.equal(f.engine.state.setId, 'youtube-set');
});

test('the final DJ completes without wrapping; pause and resume are not end signals', async () => {
  const f = fixture(); await f.engine.start('file-set'); await f.engine.poll();
  await f.engine.command('pause'); await f.engine.poll(); assert.equal(f.engine.state.phase, 'paused');
  await f.engine.command('resume'); await f.engine.poll(); assert.equal(f.engine.state.phase, 'playing');
  f.browser.end(); await f.engine.poll(); assert.equal(f.engine.state.phase, 'finished');
  await f.engine.poll(); assert.equal(f.browser.calls.filter(c => c[0] === 'begin').length, 1);
});

test('someone using the Spotify app, or a lost page during a file set, stop instead of advancing', async () => {
  for (const [setId, deck, mutation] of [
    ['spotify-set', 'spotify', f => { f.spotify.extra = { outside: 'Spotify is playing something that is not in this set.' }; }],
    ['youtube-set', 'browser', f => f.disconnect()],
    ['youtube-set', 'browser', f => { f.browser.extra = { lost: 'The Booth page stopped playing audio.' }; }],
  ]) {
    const f = fixture(); await f.engine.start(setId); await f.engine.poll(); mutation(f);
    await f.engine.poll(); assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.engine.state.setId, setId);
    assert.deepEqual(f[deck].calls.at(-1), ['pause']);
    assert.equal(f[deck === 'spotify' ? 'browser' : 'spotify'].calls.length, 0);
  }
});

test('a Spotify set keeps playing when the Booth page goes away', async () => {
  const f = fixture(); await f.engine.start('spotify-set'); await f.engine.poll();
  f.disconnect(); await f.engine.poll(); await f.engine.poll();
  assert.equal(f.engine.state.phase, 'playing'); assert.ok(!f.spotify.calls.some(c => c[0] === 'pause'));
});

test('Play after a lost page picks up at the same track and position', async () => {
  const f = fixture({ lists: { 'youtube-set': [track('one'), track('two')] } });
  await f.engine.start('youtube-set'); await f.engine.poll();
  f.browser.now = { index: 1, position: 12, state: 'playing' }; await f.engine.poll();
  f.disconnect(); await f.engine.poll();
  assert.equal(f.engine.state.phase, 'error'); assert.equal(f.engine.state.resumable, true);
  await f.engine.command('resume');
  assert.deepEqual(f.browser.calls.filter(c => c[0] === 'begin').at(-1), ['begin', ['one', 'two'], 1, 9, null]);
  assert.equal(f.engine.state.trackIndex, 1); assert.equal(f.engine.state.resumable, false);
  // Choosing the DJ from the lineup starts from the top instead.
  await f.engine.poll(); await f.engine.start('youtube-set');
  assert.deepEqual(f.browser.calls.filter(c => c[0] === 'begin').at(-1).slice(2, 4), [0, 0]);
});

test('a one-track set that ends without playing is retried once, then stops for a person', async () => {
  const f = fixture(); await f.engine.start('file-set');
  f.browser.now = { index: 0, position: 0, state: 'error' }; f.browser.extra = { error: 'the file could not be read' };
  await f.engine.poll();
  assert.deepEqual(f.browser.calls.at(-1), ['startTrack', 0, 0]); assert.equal(f.engine.state.phase, 'loading');
  f.browser.now = { index: 0, position: 0, state: 'error' }; await f.engine.poll();
  assert.equal(f.engine.state.phase, 'error'); assert.match(f.engine.state.error, /nothing in this set could be played. Needs a look/);
  assert.equal(f.engine.state.setId, 'file-set');
  assert.deepEqual(f.engine.state.skipped.map(s => [s.track, s.reason]), [['local-file', 'the file could not be read']]);
});

test('rapid overlapping commands cannot replace or finish two sets', async () => {
  const f = fixture(); await f.engine.start('spotify-set');
  const first = f.engine.command('set-next');
  await assert.rejects(f.engine.command('set-next'), /Wait for the current/);
  await first; assert.equal(f.engine.state.setId, 'youtube-set');
});

test('a next set that cannot play offline stops with a clear error and does not play a later DJ', async () => {
  const f = fixture(); await f.engine.start('spotify-set'); await f.engine.poll();
  f.library.override = async () => { throw new Error('This YouTube set is not downloaded. Use Prepare offline while online.'); };
  f.spotify.end(); await f.engine.poll();
  assert.equal(f.engine.state.phase, 'error'); assert.match(f.engine.state.error, /^YouTube DJ: This YouTube set is not downloaded/);
  assert.equal(f.browser.calls.length, 0);
});

test('a short idle settles without a failure; ten seconds of silence retries the track', async () => {
  const f = fixture(); await f.engine.start('spotify-set'); await f.engine.poll();
  f.spotify.now.state = 'idle'; await f.engine.poll();
  assert.notEqual(f.engine.state.phase, 'error'); assert.equal(f.engine.state.setId, 'spotify-set');
  f.engine.idleSince = f.engine.startedAt = Date.now() - 11000; f.spotify.now.position = 9; f.engine.state.position = 9;
  await f.engine.poll();
  assert.deepEqual(f.spotify.calls.at(-1), ['startTrack', 0, 6]);
});

test('an intentionally paused deck stays paused instead of reporting a failure', async () => {
  const f = fixture(); await f.engine.start('spotify-set'); await f.engine.poll();
  await f.engine.command('pause');
  f.spotify.now.state = 'idle'; f.engine.idleSince = f.engine.startedAt = Date.now() - 20000;
  await f.engine.poll(); assert.equal(f.engine.state.phase, 'paused'); assert.equal(f.engine.state.error, null);
});

test('a track that never starts is retried, then skipped', async () => {
  const f = fixture(); await f.engine.start('spotify-set');
  f.spotify.now.state = 'loading'; await f.engine.poll();
  f.engine.loadingSince = Date.now() - 21000; await f.engine.poll();
  assert.deepEqual(f.spotify.calls.at(-1), ['startTrack', 0, 0]);
  f.spotify.now.state = 'loading'; await f.engine.poll(); f.engine.loadingSince = Date.now() - 21000; await f.engine.poll();
  assert.equal(f.engine.state.trackIndex, 1);
  assert.deepEqual(f.engine.state.skipped.map(s => s.reason), ['it did not start within 20 seconds']);
});

test('a command arriving during a background status poll waits for it instead of failing', async () => {
  const f = fixture(); await f.engine.start('spotify-set'); await f.engine.poll();
  let release; f.spotify.gate = new Promise(resolve => { release = resolve; });
  const polling = f.engine.poll(); await tick();
  const pausing = f.engine.command('pause');
  f.spotify.gate = null; release();
  await pausing; await polling;
  assert.equal(f.engine.state.phase, 'paused'); assert.equal(f.engine.state.error, null);
});

test('cancelling a slow DJ load before anything stops keeps the current set playing', async () => {
  const f = fixture(); await f.engine.start('spotify-set'); await f.engine.poll();
  f.library.override = () => new Promise(() => {});
  const loading = f.engine.command('set-next');
  await until(() => f.engine.state.loadingSetId === 'youtube-set');
  await assert.rejects(f.engine.command('pause'), /Still getting YouTube DJ ready/);
  await f.engine.command('cancel');
  await assert.rejects(loading, /cancelled/);
  assert.equal(f.engine.state.setId, 'spotify-set'); assert.equal(f.engine.state.loadingSetId, null);
  assert.ok(!f.spotify.calls.some(c => c[0] === 'stop'));
  await f.engine.poll(); assert.equal(f.engine.state.phase, 'playing');
});

test('cancelling after the old set stopped leaves the deck stopped, and Play restarts that DJ', async () => {
  const f = fixture(); await f.engine.start('spotify-set');
  let release; const gate = new Promise(resolve => { release = resolve; });
  const begin = f.browser.begin.bind(f.browser);
  f.browser.begin = async options => { await gate; return begin(options); };
  const loading = f.engine.command('set-next');
  await until(() => f.spotify.calls.some(c => c[0] === 'stop'));
  const cancelling = f.engine.command('cancel'); release();
  await cancelling; await assert.rejects(loading, /cancelled/);
  assert.equal(f.engine.state.phase, 'stopped'); assert.equal(f.engine.state.setId, 'youtube-set');
  assert.deepEqual(f.browser.calls.at(-1), ['stop']);
  await f.engine.poll(); assert.equal(f.engine.state.phase, 'stopped');
  f.browser.begin = begin;
  await f.engine.command('resume');
  assert.equal(f.engine.state.setId, 'youtube-set'); assert.equal(f.engine.state.phase, 'loading');
});

test('choosing another DJ interrupts an automatic handover that is still loading', async () => {
  const f = fixture(); await f.engine.start('spotify-set'); await f.engine.poll();
  f.library.override = set => set.id === 'youtube-set' ? new Promise(() => {}) : { tracks: [track('local-file', 30)], unavailable: [] };
  f.spotify.end(); const polling = f.engine.poll();
  await until(() => f.engine.state.loadingSetId === 'youtube-set');
  await f.engine.start('file-set'); await polling;
  assert.equal(f.engine.state.setId, 'file-set'); assert.equal(f.engine.state.loadingSetId, null);
  assert.notEqual(f.engine.state.phase, 'error');
});

test('a failing track is retried once from where it stopped, then skipped and recorded', async () => {
  const f = fixture(); await f.engine.start('spotify-set'); await f.engine.poll();
  f.spotify.now.position = 10; await f.engine.poll();
  const breakIt = () => { f.spotify.now = { index: 0, position: 10, state: 'error' }; f.spotify.extra = { error: 'it is not playable offline' }; };
  breakIt(); await f.engine.poll();
  assert.deepEqual(f.spotify.calls.at(-1), ['startTrack', 0, 7]);
  assert.deepEqual(f.engine.state.skipped, []);
  breakIt(); await f.engine.poll();
  assert.equal(f.engine.state.trackIndex, 1); assert.notEqual(f.engine.state.phase, 'error');
  assert.deepEqual(f.engine.state.skipped.map(s => [s.track, s.dj]), [['first', 'Spotify DJ']]);
});

test('three tracks failing in a row stop the set for a person to look at', async () => {
  const f = fixture({ lists: { 'youtube-set': ['one', 'two', 'three', 'four'].map(name => track(name)) } });
  await f.engine.start('youtube-set');
  for (let i = 0; i < 6 && f.engine.state.phase !== 'error'; i++) {
    f.browser.now = { ...f.browser.now, state: 'error' }; f.browser.extra = { error: 'the audio could not be decoded' };
    await f.engine.poll();
  }
  assert.equal(f.engine.state.phase, 'error');
  assert.match(f.engine.state.error, /YouTube DJ: 3 tracks in a row failed \(last: “three”, the audio could not be decoded\)\. Needs a look/);
  assert.deepEqual(f.engine.state.skipped.map(s => s.track), ['one', 'two', 'three']);
  assert.deepEqual(f.browser.calls.at(-1), ['pause']);
});

test('tracks Spotify skips by itself are recorded and counted', async () => {
  const f = fixture({ lists: { 'spotify-set': ['a', 'b', 'c', 'd', 'e'].map(name => track(name)) } });
  await f.engine.start('spotify-set'); await f.engine.poll();
  f.spotify.now = { index: 2, position: 1, state: 'playing' }; f.spotify.passed = [1];
  await f.engine.poll();
  assert.equal(f.engine.state.trackIndex, 2); assert.notEqual(f.engine.state.phase, 'error');
  assert.deepEqual(f.engine.state.skipped.map(s => [s.track, s.reason]), [['b', 'it is not playable offline']]);
  f.spotify.now = { index: 4, position: 0, state: 'loading' }; f.spotify.passed = [2, 3];
  await f.engine.poll(); assert.notEqual(f.engine.state.phase, 'error', 'track c played, so the count started again');
});

test('tracks left out when a set starts are listed as skipped', async () => {
  const f = fixture(); f.library.unavailable['youtube-set'] = [{ name: 'gone', reason: 'it was not downloaded' }];
  await f.engine.start('youtube-set');
  assert.deepEqual(f.engine.state.skipped.map(s => [s.track, s.reason, s.dj]), [['gone', 'it was not downloaded', 'YouTube DJ']]);
});

test('a set failure discovered during a button press still stops playback and shows the problem', async () => {
  const f = fixture(); await f.engine.start('file-set');
  for (let attempt = 0; attempt < 2; attempt++) {
    f.browser.now = { index: 0, position: 0, state: 'error' };
    await f.engine.command('seek', 5).catch(() => {});
  }
  assert.equal(f.engine.state.phase, 'error'); assert.match(f.engine.state.error, /Needs a look/);
  assert.deepEqual(f.browser.calls.at(-1), ['pause']);
});

test('volume changes reach the deck that is playing', async () => {
  const f = fixture(); await f.engine.start('spotify-set');
  await f.engine.command('volume', 42);
  assert.deepEqual(f.spotify.calls.at(-1), ['volume', 42]); assert.equal(f.engine.state.volume, 42);
  await assert.rejects(f.engine.command('volume', 400), /Invalid volume/);
});

test('a break between sets: the next DJ starts automatically when it is over', async () => {
  const f = fixture(); await f.engine.command('break', 30);
  await f.engine.start('spotify-set'); await f.engine.poll();
  f.spotify.end(); await f.engine.poll();
  assert.equal(f.engine.state.phase, 'break'); assert.equal(f.engine.state.setId, 'spotify-set');
  assert.ok(f.engine.state.breakUntil > Date.now() + 29000);
  await f.engine.poll(); assert.equal(f.browser.calls.length, 0, 'nothing starts during the break');
  f.engine.state.breakUntil = Date.now() - 1; await f.engine.poll();
  assert.equal(f.engine.state.setId, 'youtube-set'); assert.equal(f.engine.state.breakUntil, null);
  // The last DJ has no break after it: the night just finishes.
  await f.engine.start('file-set'); await f.engine.poll(); f.browser.end(); await f.engine.poll();
  assert.equal(f.engine.state.phase, 'finished');
});

test('during a break, Play starts the next DJ now; Auto advance off cancels it; its length can change', async () => {
  const f = fixture(); await f.engine.command('break', 60);
  await f.engine.start('spotify-set'); await f.engine.poll(); f.spotify.end(); await f.engine.poll();
  await f.engine.command('break', 10);
  assert.ok(f.engine.state.breakUntil < Date.now() + 11000, 'a shorter break ends sooner');
  await f.engine.command('resume'); assert.equal(f.engine.state.setId, 'youtube-set');
  const g = fixture(); await g.engine.command('break', 60);
  await g.engine.start('spotify-set'); await g.engine.poll(); g.spotify.end(); await g.engine.poll();
  await g.engine.command('auto', false);
  assert.equal(g.engine.state.phase, 'finished'); g.engine.state.breakUntil = Date.now() - 1; await g.engine.poll();
  assert.equal(g.engine.state.setId, 'spotify-set');
  await assert.rejects(g.engine.command('break', -5), /0 to 3600/);
});

test('the engine reports how much of the active set is left', async () => {
  const f = fixture({ lists: { 'spotify-set': [track('a', 100), track('b', 200), track('c', 300)] } });
  await f.engine.start('spotify-set');
  assert.equal(f.engine.state.setRemaining, 600);
  f.spotify.now = { index: 1, position: 50, state: 'playing' }; await f.engine.poll();
  assert.equal(f.engine.state.setRemaining, 450);
});

for (const source of ['pause', 'pending']) test(source + ' blocks automatic handover even with a timed break', async () => {
  const { sets, engine, spotify, browser } = fixture();
  sets.splice(1, 0, { id: 'event', source, dj: 'Ceremony' });
  await engine.command('break', 60);
  await engine.start('spotify-set', true);
  spotify.end();
  await engine.poll();
  assert.equal(engine.state.phase, 'hold');
  assert.equal(engine.state.breakUntil, null);
  await engine.poll();
  assert.equal(engine.deck, null);
  assert.equal(browser.calls.length, 0);
  await engine.command('resume');
  assert.equal(engine.state.setId, 'youtube-set');
  assert.equal(engine.deck, browser);
});

test('stop releases a paused deck for switching nights', async () => {
  const {engine, spotify} = fixture();
  await engine.start('spotify-set',true);
  await engine.command('pause');
  await engine.command('stop');
  assert.equal(engine.state.phase,'idle');
  assert.equal(engine.deck,null);
  assert.equal(spotify.now,null);
});

test('stop failure prevents a handover and keeps the deck available for a retry', async () => {
  const {engine, spotify, browser} = fixture();
  await engine.start('spotify-set');
  spotify.stop = async () => { throw new Error('Spotify not responding'); };
  await assert.rejects(engine.command('set-next'), /not responding/);
  assert.equal(engine.state.phase, 'error');
  assert.equal(engine.deck, spotify);
  assert.equal(browser.calls.length, 0);
});

test('removing the break anchor never wraps to the first set', async () => {
  const {engine, spotify, sets, reorder, browser} = fixture();
  await engine.command('break', 5);
  await engine.start('spotify-set');
  await engine.poll();
  spotify.end(); await engine.poll();
  assert.equal(engine.state.phase, 'break');
  reorder(sets.slice(1));
  engine.state.breakUntil = 0;
  await engine.poll();
  assert.equal(engine.state.phase, 'error');
  assert.equal(browser.calls.length, 0);
});

test('intro completes before autoplay starts the next deck and does not repeat on resume', async () => {
  const { engine, sets, spotify, browser } = fixture();
  let calls = 0;
  engine.announce = async set => {
    calls++;
    assert.equal(set.id, sets[1].id);
    assert.equal(engine.state.announcing, true);
    assert.equal(spotify.now, null);
    assert.equal(browser.now, null);
  };
  Object.assign(sets[1], { announce: true, introSeconds: 6 });
  await engine.start(sets[0].id);
  spotify.end();
  await engine.poll();
  assert.ok(browser.now);
  assert.equal(engine.state.skipped.length, 0);
  await engine.command('pause');
  await engine.command('resume');
  assert.equal(calls, 1);
});

test('cancelling an announcement also cancels the pending music', async () => {
  const { engine, sets, spotify } = fixture();
  sets[0].announce = true;
  engine.announce = (_, signal) => new Promise(resolve => signal.addEventListener('abort', resolve));
  const cancelled = assert.rejects(engine.start(sets[0].id), /cancelled/);
  await until(() => engine.state.announcing);
  await engine.cancelLoad();
  await cancelled;
  assert.equal(spotify.now, null);
  assert.equal(engine.state.phase, 'stopped');
});

test('missing intro reports a skip without losing music and pauses stay silent', async () => {
  const { engine, sets, spotify } = fixture();
  for (const set of sets) set.announce = true;
  sets[1].source = 'pause';
  engine.announce = async () => { throw new Error('missing'); };
  await engine.start(sets[0].id);
  assert.ok(spotify.now);
  await engine.start(sets[1].id);
  assert.equal(engine.state.phase, 'hold');
  assert.equal(engine.state.skipped.length, 1);
});

test('changing Auto advance during the opening announcement sticks when playback begins', async () => {
  const { engine, sets, spotify, browser } = fixture();
  Object.assign(sets[0], { announce: true, introSeconds: 6 });
  let finish;
  engine.announce = () => new Promise(resolve => { finish = resolve; });
  const started = engine.start(sets[0].id, true);
  await until(() => engine.state.announcing);
  await engine.command('auto', false);
  finish();
  await started;
  assert.equal(engine.state.autoAdvance, false);
  spotify.end();
  await engine.poll();
  assert.equal(engine.state.phase, 'finished');
  assert.equal(browser.now, null);
});
