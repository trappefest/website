import test from 'node:test';
import assert from 'node:assert/strict';
import { MusicAssistantEngine } from '../music-assistant.mjs';

const playerId = 'booth-test-player-01234567890123456789';
const track = (name, duration = 20) => ({ item_id: name, name, duration, available: true });
function fixture() {
  const sets = [
    { id: 'spotify-set', dj: 'Spotify DJ', source: 'spotify', url: 'spotify:playlist:1234567890123456789012' },
    { id: 'youtube-set', dj: 'YouTube DJ', source: 'youtube', url: 'https://www.youtube.com/watch?v=4YeNC-CXQiQ' },
    { id: 'file-set', dj: 'File DJ', source: 'file', file: 'mix.mp3' },
  ];
  let lineup = { sets }, controller = true, items = [], queue;
  const calls = [];
  const rpc = async (command, args) => {
    calls.push({ command, args });
    if (command === 'music/item_by_uri') return { item_id: 'playlist', provider: 'spotify--test' };
    if (command === 'music/playlists/playlist_tracks') return [track('first'), track('last')];
    if (command === 'music/item') return track('local-file', 30);
    if (command === 'players/get') return { available: true };
    if (command === 'players/all') return [{ player_id: playerId, available: true }];
    if (command === 'player_queues/play_media') {
      items = args.media.map((t, i) => ({ ...t, queue_item_id: `queue-${t.name}-${i}` }));
      queue = { current_item: items[0], current_index: 0, state: 'playing', elapsed_time: 1,
        repeat_mode: 'off', shuffle_enabled: false, autoplay_enabled: false, ended: false };
    }
    if (command === 'player_queues/items') return structuredClone(items);
    if (command === 'player_queues/get') return structuredClone(queue);
    if (command === 'player_queues/play_index') Object.assign(queue, { current_index: args.index, current_item: items[args.index], elapsed_time: 0, ended: false });
    if (command === 'player_queues/seek') queue.elapsed_time = args.position;
    if (command === 'player_queues/stop' && queue) queue.state = 'idle';
    if (command === 'player_queues/pause') queue.state = 'paused';
    if (command === 'player_queues/resume') queue.state = 'playing';
  };
  const engine = new MusicAssistantEngine({ dataDir: '/tmp', root: '/tmp', getLineup: () => lineup,
    hasController: () => controller, rpc, resolver: async () => [track('youtube-audio', 40)] });
  const end = async () => {
    queue.elapsed_time = queue.current_item.duration - 1; await engine.poll();
    Object.assign(queue, { current_index: items.length - 1, current_item: items.at(-1), elapsed_time: items.at(-1).duration - 1 });
    await engine.poll();
    Object.assign(queue, { ended: true, state: 'idle' });
  };
  return { engine, sets, calls, end, queue: () => queue, items: () => items,
    reorder: sets => { lineup = { sets }; }, disconnect: () => { controller = false; } };
}

test('finite Spotify queue uses explicit track order and disables all recommendation/repeat/shuffle sources', async () => {
  const f = fixture(); await f.engine.start('spotify-set', playerId);
  const play = f.calls.find(c => c.command === 'player_queues/play_media');
  assert.deepEqual(play.args.media.map(t => t.name), ['first', 'last']);
  assert.equal(play.args.shuffle, false);
  assert.ok(f.calls.some(c => c.command === 'player_queues/autoplay' && c.args.autoplay_enabled === false));
  assert.ok(f.calls.some(c => c.command === 'player_queues/repeat' && c.args.repeat_mode === 'off'));
});

test('natural queue end advances exactly once to the next DJ in the current reordered lineup', async () => {
  const f = fixture(); await f.engine.start('spotify-set', playerId); await f.engine.poll();
  f.reorder([f.sets[0], f.sets[2], f.sets[1]]); await f.end(); await f.engine.poll();
  assert.equal(f.engine.state.setId, 'file-set');
  await f.engine.poll();
  assert.equal(f.calls.filter(c => c.command === 'player_queues/play_media').length, 2);
  assert.deepEqual(f.engine.state.completed, ['spotify-set']);
});

test('exact-end seeks advance internal tracks, then the DJ boundary; auto-off stops at that boundary', async () => {
  const f = fixture(); await f.engine.start('spotify-set', playerId, false);
  await f.engine.command('seek', 20);
  assert.equal(f.engine.state.trackIndex, 1);
  assert.equal(f.engine.state.setId, 'spotify-set');
  await f.engine.command('seek', 20);
  assert.equal(f.engine.state.phase, 'finished');
  assert.equal(f.engine.state.setId, 'spotify-set');
  assert.ok(!f.calls.some(c => c.command === 'player_queues/seek'));
  await f.engine.command('set-next'); assert.equal(f.engine.state.setId, 'youtube-set');
});

test('final DJ completes without wrapping or adding tracks; pause and idle are not end signals', async () => {
  const f = fixture(); await f.engine.start('file-set', playerId); await f.engine.poll();
  await f.engine.command('pause'); await f.engine.poll(); assert.equal(f.engine.state.phase, 'paused');
  await f.engine.command('resume'); await f.engine.poll(); assert.equal(f.engine.state.setId, 'file-set');
  await f.end(); await f.engine.poll(); assert.equal(f.engine.state.phase, 'finished');
  await f.engine.poll(); assert.equal(f.calls.filter(c => c.command === 'player_queues/play_media').length, 1);
});

test('outside queue changes, lost controller, and recommendations stop instead of advancing', async () => {
  for (const mutation of [
    f => { f.items().push({ ...track('intruder'), queue_item_id: 'outside' }); },
    f => { f.queue().autoplay_enabled = true; },
    f => f.disconnect(),
  ]) {
    const f = fixture(); await f.engine.start('spotify-set', playerId); await f.engine.poll(); mutation(f);
    await f.engine.poll(); assert.equal(f.engine.state.phase, 'error');
    assert.equal(f.engine.state.setId, 'spotify-set');
    assert.equal(f.calls.at(-1).command, 'player_queues/stop');
    assert.equal(f.calls.filter(c => c.command === 'player_queues/play_media').length, 1);
  }
});

test('a one-track set that ends without playing is retried once, then stops for a person instead of handing over', async () => {
  const f = fixture(); await f.engine.start('file-set', playerId);
  Object.assign(f.queue(), { ended: true, state: 'idle', elapsed_time: 0 }); await f.engine.poll();
  assert.equal(f.engine.state.phase, 'loading'); assert.equal(f.calls.at(-1).command, 'player_queues/play_index');
  Object.assign(f.queue(), { ended: true, state: 'idle', elapsed_time: 0 }); await f.engine.poll();
  assert.equal(f.engine.state.phase, 'error'); assert.match(f.engine.state.error, /nothing in this set could be played. Needs a look/);
  assert.equal(f.engine.state.setId, 'file-set');
  assert.equal(f.calls.filter(c => c.command === 'player_queues/play_media').length, 1);
});

test('a future track flagged unavailable does not interrupt the one playing now', async () => {
  const f = fixture(); await f.engine.start('spotify-set', playerId); await f.engine.poll();
  f.items()[1].available = false; await f.engine.poll();
  assert.equal(f.engine.state.phase, 'playing'); assert.equal(f.engine.state.error, null);
});

test('rapid overlapping commands cannot replace or finish two sets', async () => {
  const f = fixture(); await f.engine.start('spotify-set', playerId);
  const first = f.engine.command('set-next');
  await assert.rejects(f.engine.command('set-next'), /Wait for the current/);
  await first; assert.equal(f.engine.state.setId, 'youtube-set');
});

test('unavailable next source stops with a clear error and does not play a later DJ', async () => {
  const f = fixture(); await f.engine.start('spotify-set', playerId); await f.engine.poll();
  f.engine.cache.clear(); f.engine.resolverOverride = async () => { throw new Error('Public video unavailable'); };
  await f.end(); await f.engine.poll();
  assert.equal(f.engine.state.phase, 'error'); assert.match(f.engine.state.error, /^YouTube DJ: Public video unavailable/);
  assert.equal(f.calls.filter(c => c.command === 'player_queues/play_media').length, 1);
});

test('normal Sendspin identity resolves to its parent queue and remains stable across DJ changes', async () => {
  const f = fixture(); const original = f.engine.rpcOverride;
  f.engine.rpcOverride = async (command, args) => command === 'players/all'
    ? [{ player_id: 'up123456', available: true, output_protocols: [{ output_protocol_id: playerId, available: true }] }]
    : original(command, args);
  await f.engine.start('spotify-set', playerId);
  assert.equal(f.engine.state.playerId, 'up123456'); assert.equal(f.engine.state.clientId, playerId);
  await f.engine.command('set-next'); assert.equal(f.engine.state.setId, 'youtube-set');
  assert.ok(f.calls.filter(c => c.command === 'player_queues/play_media').every(c => c.args.queue_id === 'up123456'));
});

test('temporary idle during a seek/end settles without inventing failure or completion', async () => {
  const f = fixture(); await f.engine.start('spotify-set', playerId); await f.engine.poll();
  f.queue().state = 'idle'; await f.engine.poll();
  assert.notEqual(f.engine.state.phase, 'error');
  assert.equal(f.engine.state.setId, 'spotify-set');
  await f.end(); await f.engine.poll(); assert.equal(f.engine.state.setId, 'youtube-set');
});

test('snapshot never contains authentication secrets', () => {
  const f = fixture(); f.engine.accessToken = 'test-private-credential';
  assert.ok(!JSON.stringify(f.engine.snapshot()).includes('test-private-credential'));
});

test('an unavailable future warmup does not block a valid current or next track', async () => {
  const f = fixture();
  f.engine.resolverOverride = async () => [track('one'), track('two'), track('unavailable-future')];
  f.engine.warmTrack = async item => { if (item?.name === 'unavailable-future') throw new Error('Cannot warm future track'); };
  await f.engine.start('youtube-set', playerId);
  await f.engine.command('next');
  assert.equal(f.engine.state.trackIndex, 1); assert.notEqual(f.engine.state.phase, 'error');
});

test('an unexpected early jump is a source failure rather than a natural track completion', async () => {
  const f = fixture(); await f.engine.start('spotify-set', playerId); await f.engine.poll();
  Object.assign(f.queue(), { current_index: 1, current_item: f.items()[1], elapsed_time: 1 });
  await f.engine.poll(); assert.equal(f.engine.state.phase, 'error');
  assert.match(f.engine.state.error, /skipped tracks unexpectedly/);
});

test('a native browser player takes priority over an old protocol wrapper', async () => {
  const f = fixture(); const original = f.engine.rpcOverride;
  f.engine.rpcOverride = async (command, args) => command === 'players/all'
    ? [{ player_id: 'old-wrapper', available: true, output_protocols: [{ output_protocol_id: playerId, available: true }] },
      { player_id: playerId, type: 'player', available: true }]
    : original(command, args);
  await f.engine.start('spotify-set', playerId); assert.equal(f.engine.state.playerId, playerId);
});

test('MA releasing an intentionally paused stream stays paused instead of reporting a failure', async () => {
  const f = fixture(); await f.engine.start('spotify-set', playerId); await f.engine.poll();
  await f.engine.command('pause');
  f.queue().state = 'idle'; f.engine.idleSince = Date.now() - 20000; f.engine.startedAt = Date.now() - 20000;
  await f.engine.poll(); assert.equal(f.engine.state.phase, 'paused'); assert.equal(f.engine.state.error, null);
});

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) { for (let i = 0; i < 200 && !check(); i++) await tick(); assert.ok(check(), 'expected state was not reached'); }

test('a command arriving during a background status poll waits for it instead of failing', async () => {
  const f = fixture(); await f.engine.start('spotify-set', playerId); await f.engine.poll();
  const original = f.engine.rpcOverride; let release;
  const gate = new Promise(resolve => { release = resolve; });
  f.engine.rpcOverride = async (command, args) => { if (command === 'player_queues/get') await gate; return original(command, args); };
  const polling = f.engine.poll(); await tick();
  const pausing = f.engine.command('pause');
  f.engine.rpcOverride = original; release();
  await pausing; await polling;
  assert.equal(f.engine.state.phase, 'paused'); assert.equal(f.engine.state.error, null);
});

test('cancelling a slow DJ load before the queue is replaced keeps the current set playing', async () => {
  const f = fixture(); f.engine.resolverOverride = () => new Promise(() => {});
  await f.engine.start('spotify-set', playerId); await f.engine.poll();
  const stops = () => f.calls.filter(c => c.command === 'player_queues/stop').length, stopsBefore = stops();
  const loading = f.engine.command('set-next');
  await until(() => f.engine.state.loadingSetId === 'youtube-set');
  await assert.rejects(f.engine.command('pause'), /Still getting YouTube DJ ready/);
  await f.engine.command('cancel');
  await assert.rejects(loading, /cancelled/);
  assert.equal(f.engine.state.setId, 'spotify-set'); assert.equal(f.engine.state.loadingSetId, null);
  assert.notEqual(f.engine.state.phase, 'error');
  assert.equal(stops(), stopsBefore);
  await f.engine.poll(); assert.equal(f.engine.state.phase, 'playing');
});

test('cancelling after the old queue was replaced stops cleanly, and Play restarts that DJ', async () => {
  const f = fixture(); await f.engine.start('spotify-set', playerId);
  const original = f.engine.rpcOverride; let release;
  const gate = new Promise(resolve => { release = resolve; });
  f.engine.rpcOverride = async (command, args) => { if (command === 'player_queues/play_media') await gate; return original(command, args); };
  const loading = f.engine.command('set-next');
  await until(() => f.calls.filter(c => c.command === 'player_queues/clear').length === 2);
  const cancelling = f.engine.command('cancel'); release(); f.engine.rpcOverride = original;
  await cancelling; await assert.rejects(loading, /cancelled/);
  assert.equal(f.engine.state.phase, 'stopped'); assert.equal(f.engine.state.setId, 'youtube-set');
  assert.equal(f.calls.at(-1).command, 'player_queues/stop');
  await f.engine.poll(); assert.equal(f.engine.state.phase, 'stopped');
  await f.engine.command('resume');
  assert.equal(f.engine.state.setId, 'youtube-set'); assert.equal(f.engine.state.phase, 'loading');
});

test('choosing another DJ interrupts an automatic handover that is still loading', async () => {
  const f = fixture(); f.engine.resolverOverride = () => new Promise(() => {});
  await f.engine.start('spotify-set', playerId); await f.engine.poll();
  await f.end(); const polling = f.engine.poll();
  await until(() => f.engine.state.loadingSetId === 'youtube-set');
  await f.engine.start('file-set', playerId); await polling;
  assert.equal(f.engine.state.setId, 'file-set'); assert.equal(f.engine.state.loadingSetId, null);
  assert.notEqual(f.engine.state.phase, 'error');
});

test('a failing track is retried once from where it stopped, then skipped and recorded', async () => {
  const f = fixture(); await f.engine.start('spotify-set', playerId); await f.engine.poll();
  f.queue().elapsed_time = 10; await f.engine.poll();
  const breakFirst = () => { f.items()[0].available = false; Object.assign(f.queue(), { current_item: f.items()[0], state: 'idle' }); };
  breakFirst(); await f.engine.poll();
  assert.ok(f.calls.some(c => c.command === 'player_queues/play_index' && c.args.index === 0));
  assert.deepEqual(f.calls.at(-1), { command: 'player_queues/seek', args: { queue_id: playerId, position: 7 } });
  assert.deepEqual(f.engine.state.skipped, []);
  breakFirst(); await f.engine.poll();
  assert.equal(f.engine.state.trackIndex, 1); assert.notEqual(f.engine.state.phase, 'error');
  assert.equal(f.engine.state.skipped.length, 1);
  assert.equal(f.engine.state.skipped[0].track, 'first'); assert.equal(f.engine.state.skipped[0].dj, 'Spotify DJ');
});

test('three tracks failing in a row stop the set for a person to look at', async () => {
  const f = fixture();
  f.engine.resolverOverride = async () => ['one', 'two', 'three', 'four'].map(name => track(name));
  f.engine.warmTrack = async item => { if (['two', 'three'].includes(item?.name)) throw Object.assign(new Error('nope'), { reason: 'YouTube could not prepare the audio' }); };
  await f.engine.start('youtube-set', playerId); await f.engine.poll();
  const breakFirst = () => { f.items()[0].available = false; Object.assign(f.queue(), { current_item: f.items()[0], state: 'idle' }); };
  breakFirst(); await f.engine.poll(); breakFirst(); await f.engine.poll();
  assert.equal(f.engine.state.phase, 'error');
  assert.match(f.engine.state.error, /YouTube DJ: 3 tracks in a row failed \(last: “three”, YouTube could not prepare the audio\)\. Needs a look/);
  assert.deepEqual(f.engine.state.skipped.map(s => s.track), ['one', 'two', 'three']);
  assert.equal(f.calls.at(-1).command, 'player_queues/stop');
});

test('an opening track that cannot be prepared is skipped; three in a row refuse to start', async () => {
  const f = fixture();
  f.engine.resolverOverride = async () => ['one', 'two', 'three', 'four'].map(name => track(name));
  let broken = ['one'];
  f.engine.warmTrack = async item => { if (broken.includes(item?.name)) throw new Error('nope'); };
  await f.engine.start('youtube-set', playerId);
  const play = f.calls.find(c => c.command === 'player_queues/play_media');
  assert.deepEqual(play.args.media.map(t => t.name), ['two', 'three', 'four']);
  assert.deepEqual(f.engine.state.skipped.map(s => s.track), ['one']);
  const g = fixture(); g.engine.resolverOverride = f.engine.resolverOverride;
  g.engine.warmTrack = async item => { if (['one', 'two', 'three'].includes(item?.name)) throw new Error('nope'); };
  await assert.rejects(g.engine.start('youtube-set', playerId), /3 tracks in a row could not be prepared/);
  assert.equal(g.engine.state.phase, 'error'); assert.equal(g.calls.filter(c => c.command === 'player_queues/play_media').length, 0);
});

test('playlist items already known to be unavailable are left out and listed, not fatal', async () => {
  const f = fixture();
  f.engine.resolverOverride = async () => [track('kept'), { name: 'gone', available: false, reason: 'private, deleted or without a fixed length' }];
  const prepared = await f.engine.prepare();
  const youtube = prepared.find(p => p.setId === 'youtube-set');
  assert.equal(youtube.count, 1); assert.deepEqual(youtube.unavailable.map(u => u.name), ['gone']);
  await f.engine.start('youtube-set', playerId);
  assert.deepEqual(f.calls.find(c => c.command === 'player_queues/play_media').args.media.map(t => t.name), ['kept']);
  assert.deepEqual(f.engine.state.skipped.map(s => s.track), ['gone']);
  f.engine.resolverOverride = async () => [{ name: 'gone', available: false }];
  f.engine.cache.clear();
  await assert.rejects(f.engine.start('youtube-set', playerId), /Nothing in YouTube DJ’s playlist can be played/);
});

test('Music Assistant moving past a track it flagged unavailable is recorded as a skip, not an error', async () => {
  const f = fixture(); await f.engine.start('spotify-set', playerId); await f.engine.poll();
  f.items()[0].available = false;
  Object.assign(f.queue(), { current_index: 1, current_item: f.items()[1], elapsed_time: 1 });
  await f.engine.poll();
  assert.equal(f.engine.state.trackIndex, 1); assert.notEqual(f.engine.state.phase, 'error');
  assert.deepEqual(f.engine.state.skipped.map(s => s.track), ['first']);
});

test('a set failure discovered during a button press still stops playback and shows the problem', async () => {
  const f = fixture(); f.engine.resolverOverride = async () => [track('only')];
  await f.engine.start('youtube-set', playerId);
  for (let attempt = 0; attempt < 2; attempt++) {
    Object.assign(f.queue(), { ended: true, state: 'idle', elapsed_time: 0 });
    await f.engine.command('pause').catch(() => {});
  }
  assert.equal(f.engine.state.phase, 'error'); assert.match(f.engine.state.error, /Needs a look/);
  assert.equal(f.calls.at(-1).command, 'player_queues/stop');
});
