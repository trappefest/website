import test from 'node:test';
import assert from 'node:assert/strict';
import { SpotifyDeck, BrowserDeck } from '../decks.mjs';
import { SpotifyApp } from '../spotify-app.mjs';

const ids = ['a', 'b', 'c'].map(letter => letter.repeat(22));
const tracks = ids.map((id, i) => ({ name: `Track ${i + 1}`, duration: 100, spotifyId: id }));
const context = 'spotify:playlist:' + 'p'.repeat(22);

// Stands in for the Spotify app: tests set what it reports.
function fakeApp() {
  const app = { calls: [], now: { running: true, state: 'playing', id: ids[0], position: 1, duration: 100, shuffling: false, repeating: false, name: 'Track 1' } };
  for (const name of ['setup', 'pause', 'resume', 'seek', 'setVolume', 'next', 'previous']) app[name] = async (...args) => { app.calls.push([name, ...args]); if (name === 'pause') app.now.state = 'paused'; };
  app.play = async (id, ctx) => { app.calls.push(['play', id, ctx]); };
  app.status = async () => ({ ...app.now });
  return app;
}
async function started(index = 0) {
  const app = fakeApp(), deck = new SpotifyDeck(app);
  await deck.begin({ tracks, context, volume: 25, index });
  deck.requested.at -= 7000; // Past the moment where Spotify may still report the previous track.
  return { app, deck };
}

test('Spotify starts the set inside its playlist, with shuffle and repeat off', async () => {
  const { app } = await started();
  assert.deepEqual(app.calls, [['setup', 25], ['play', ids[0], context]]);
});

test('natural advance follows Spotify; tracks it skips are reported as passed', async () => {
  const { app, deck } = await started();
  assert.equal((await deck.status()).state, 'playing');
  Object.assign(app.now, { id: ids[1], position: 0.5 });
  let status = await deck.status(); assert.equal(status.index, 1); assert.deepEqual(status.passed, []);
  const fresh = await started();
  Object.assign(fresh.app.now, { id: ids[2], position: 0.5 }); // Tracks 1 and 2 were never heard: not downloaded.
  status = await fresh.deck.status(); assert.equal(status.index, 2); assert.deepEqual(status.passed, [0, 1]);
});

test('the previous track reported right after a request is treated as loading, not as a skip', async () => {
  const app = fakeApp(), deck = new SpotifyDeck(app);
  await deck.begin({ tracks, context, index: 2 });
  const status = await deck.status();
  assert.equal(status.index, 2); assert.equal(status.state, 'loading'); assert.deepEqual(status.passed, []);
});

test('Booth pauses Spotify exactly at the end of the set’s last track', async () => {
  const { app, deck } = await started(2);
  Object.assign(app.now, { id: ids[2], position: 99.7 });
  await deck.status(); // Seen playing.
  app.now.position = 99.8;
  assert.equal((await deck.status()).state, 'playing');
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(app.calls.at(-1), ['pause']);
  const status = await deck.status(); assert.equal(status.state, 'ended'); assert.equal(status.reachedEnd, true);
});

test('Spotify moving past the last track (a marked final track, or a wrap) ends the set', async () => {
  const { app, deck } = await started(1);
  deck.tracks = tracks.slice(0, 2); // Final track marked at Track 2.
  Object.assign(app.now, { id: ids[1], position: 50 }); await deck.status();
  Object.assign(app.now, { id: ids[2], position: 0.2 });
  assert.equal((await deck.status()).state, 'ended');
  assert.deepEqual(app.calls.at(-1), ['pause']);
});

test('something outside the set playing in Spotify is reported; a relinked request is accepted', async () => {
  const { app, deck } = await started();
  await deck.status();
  Object.assign(app.now, { id: 'z'.repeat(22), position: 30 });
  assert.match((await deck.status()).outside, /not in this set/);
  const relink = await started(1);
  Object.assign(relink.app.now, { id: 'r'.repeat(22), position: 1 });
  const status = await relink.deck.status(); assert.equal(status.index, 1); assert.equal(status.outside, undefined);
});

test('a stalled position reads as loading; shuffle switched on in the app is switched off again', async () => {
  const { app, deck } = await started();
  await deck.status();
  deck.lastMoveAt -= 3000;
  assert.equal((await deck.status()).state, 'loading');
  app.now.shuffling = true; await deck.status();
  assert.deepEqual(app.calls.at(-1), ['setup']);
});

test('the AppleScript bridge parses status regardless of the Mac’s decimal separator', async () => {
  const scripts = [];
  const app = new SpotifyApp(async script => { scripts.push(script); return `playing\tspotify:track:${ids[0]}\t12500\t164000\tfalse\tfalse\tJe pense à vous`; }, undefined, { front: async () => '/Applications/Safari.app' });
  assert.deepEqual(await app.status(), { running: true, state: 'playing', id: ids[0], position: 12.5, duration: 164, shuffling: false, repeating: false, name: 'Je pense à vous' });
  await app.seek(12.25); assert.match(scripts.at(-1), /set player position to 12\.3/);
  await assert.rejects(app.play('not-an-id', context), /Invalid Spotify/);

  const stopped = new SpotifyApp(async () => 'not-running');
  assert.deepEqual(await stopped.status(), { running: false, state: 'stopped' });
});

test('the page deck: instructions are numbered, reports must match, silence is noticed', async () => {
  const deck = new BrowserDeck({ staleAfter: 50 }); const sent = [];
  deck.on('deck', value => sent.push(value));
  await deck.begin({ tracks: [{ name: 'One', url: 'audio/one.mp3', duration: 30 }] });
  assert.equal(sent.length, 1); assert.equal(sent[0].playing, true);
  assert.equal((await deck.status()).state, 'loading');
  deck.receive({ seq: sent[0].seq - 1, index: 0, position: 5, duration: 30, state: 'playing' });
  assert.equal((await deck.status()).state, 'loading', 'an old report is ignored');
  deck.receive({ seq: sent[0].seq, index: 0, position: 5, duration: 30, state: 'playing' });
  assert.deepEqual(await deck.status(), { index: 0, position: 5, duration: 30, state: 'playing', error: undefined, reachedEnd: false });
  await deck.pause(); assert.equal(sent.at(-1).playing, false); assert.equal(sent.at(-1).position, null);
  deck.receive({ seq: sent.at(-1).seq, index: 0, position: 5, duration: 30, state: 'blocked' });
  assert.match((await deck.status()).lost, /blocked audio/);
  await deck.resume(); await new Promise(resolve => setTimeout(resolve, 60));
  assert.match((await deck.status()).lost, /stopped playing audio/);
});

test('within a set Booth never starts a track (which brings Spotify forward): it skips, goes back and seeks', async () => {
  const { app, deck } = await started();
  Object.assign(app.now, { id: ids[0], position: 10 }); await deck.status(); // Track 1 heard.
  app.calls.length = 0;
  await deck.startTrack(1); assert.deepEqual(app.calls, [['next']]);
  Object.assign(app.now, { id: ids[1], position: 3 }); deck.requested.at -= 7000; await deck.status(); await deck.status();
  app.calls.length = 0;
  await deck.startTrack(1, 7); assert.deepEqual(app.calls, [['seek', 7], ['resume']], 'a retry from where it stopped');
  app.calls.length = 0;
  await deck.startTrack(0); assert.deepEqual(app.calls, [['seek', 0], ['previous']]);
  app.calls.length = 0;
  await deck.startTrack(2); assert.equal(app.calls[0][0], 'play', 'a jump of more than one track starts it directly');
  const fresh = await started(); // A new set always starts its playlist.
  assert.equal(fresh.app.calls.filter(c => c[0] === 'play').length, 1);
});

test('after Spotify comes forward for a new set, Booth returns once it has settled, without flickering', async () => {
  let current = '/Applications/Google Chrome.app';
  const reopened = [];
  const focus = { front: async () => current, reopen: async app => { reopened.push(app); current = app; }, every: 5, settle: 40, watchFor: 300, log: () => {} };
  const app = new SpotifyApp(async () => { setTimeout(() => { current = '/Applications/Spotify.app'; }, 5); return ''; }, undefined, focus);
  await app.play(ids[0], context);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(reopened, [], 'not while Spotify is still coming forward');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(reopened, ['/Applications/Google Chrome.app']); assert.equal(current, '/Applications/Google Chrome.app');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(reopened.length, 1, 'exactly once');
  // Other commands never touch focus; and if Spotify was already in front, it stays.
  const touched = []; const quiet = new SpotifyApp(async () => '', undefined, { front: async () => { touched.push('front'); return '/Applications/Spotify.app'; }, reopen: async a => touched.push(a), every: 5, settle: 1, watchFor: 30, log: () => {} });
  await quiet.next(); await quiet.seek(4); await quiet.setVolume(80); await quiet.resume();
  assert.deepEqual(touched, []);
  await quiet.play(ids[0], context); await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(touched, ['front']);
});

test('the same track twice in a playlist: Booth follows the right copy', async () => {
  // A, B, A: reaching the second A must move forward to it, not back to the first.
  const app = fakeApp(), deck = new SpotifyDeck(app);
  const list = [ids[0], ids[1], ids[0], ids[2]].map((id, i) => ({ name: `Track ${i + 1}`, duration: 100, spotifyId: id }));
  await deck.begin({ tracks: list, context }); deck.requested.at -= 7000;
  Object.assign(app.now, { id: ids[1], position: 1 }); await deck.status();
  Object.assign(app.now, { id: ids[0], position: 1 });
  let status = await deck.status(); assert.equal(status.index, 2); assert.deepEqual(status.passed, []);
  // A, A, B: Spotify moving on to the second copy looks like the same track starting over.
  const twice = fakeApp(), next = new SpotifyDeck(twice);
  await next.begin({ tracks: [ids[0], ids[0], ids[1]].map((id, i) => ({ name: `T${i}`, duration: 100, spotifyId: id })), context }); next.requested.at -= 7000;
  Object.assign(twice.now, { id: ids[0], position: 99 }); await next.status();
  Object.assign(twice.now, { id: ids[0], position: 0.5 });
  status = await next.status(); assert.equal(status.index, 1); assert.deepEqual(status.passed, []);
});

test('after switching back once, Booth leaves Spotify alone if the host opens it again', async () => {
  let current = '/Applications/Google Chrome.app';
  const reopened = [];
  const focus = { front: async () => current, reopen: async app => { reopened.push(app); current = app; }, every: 5, settle: 20, watchFor: 300, log: () => {} };
  const app = new SpotifyApp(async () => { setTimeout(() => { current = '/Applications/Spotify.app'; }, 5); return ''; }, undefined, focus);
  await app.play(ids[0], context);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(reopened, ['/Applications/Google Chrome.app']);
  current = '/Applications/Spotify.app'; // The host opens Spotify on purpose.
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(reopened.length, 1); assert.equal(current, '/Applications/Spotify.app');
});

test('native shuffle follows the actual order without reopening Spotify or reporting skips', async () => {
  const app = fakeApp(), deck = new SpotifyDeck(app), queue = [...tracks];
  await deck.begin({tracks:queue, context, shuffle:true});
  assert.deepEqual(app.calls[0], ['setup', undefined, true]);
  for (const [i, id] of [ids[0],ids[2],ids[1]].entries()) {
    Object.assign(app.now,{state:'playing',shuffling:true,id,position:1});
    const report = await deck.status();
    assert.equal(report.index,i);
    assert.deepEqual(report.passed,[]);
    assert.equal(queue[i].spotifyId,id);
  }
  app.now.id = ids[0];
  assert.equal((await deck.status()).state,'ended');
  assert.deepEqual(app.calls.filter(c=>c[0]==='play').map(c=>c[1]),[ids[0]]);
  assert.equal(app.calls.at(-1)[0],'pause');
});

test('shuffled Next uses the existing queue and rejects unrelated music', async () => {
  const app = fakeApp(), deck = new SpotifyDeck(app);
  await deck.begin({tracks:[...tracks], context, shuffle:true});
  await deck.status();
  await deck.startTrack(1);
  assert.equal(app.calls.at(-1)[0],'next');
  app.now.id = ids[2];
  assert.equal((await deck.status()).index,1);
  app.now.id = 'z'.repeat(22);
  assert.match((await deck.status()).outside,/left this shuffled playlist/);
});

test('a host pause near the end of the final Spotify track never ends the set', async () => {
  const { app, deck } = await started(2);
  Object.assign(app.now, { id: ids[2], position: 99 });
  await deck.status();
  await deck.pause();
  assert.equal((await deck.status()).state, 'paused');
  assert.equal(deck.endTimer, null);
  await deck.resume();
  app.now.state = 'playing';
  assert.equal((await deck.status()).state, 'playing');
  await deck.stop();
});

test('late page reports cannot displace a newer playback instruction', async () => {
  const deck = new BrowserDeck();
  await deck.begin({ tracks });
  const before = deck.seq;
  await deck.pause();
  deck.receive({ seq: deck.seq, index: 0, state: 'paused' });
  deck.receive({ seq: before, index: 0, state: 'playing' });
  assert.equal((await deck.status()).state, 'paused');
});
