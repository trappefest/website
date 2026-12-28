import test from 'node:test';
import assert from 'node:assert/strict';
import { spotifyUri, youtubeSource, moveSet, formatTime } from '../core.mjs';

test('source parsing accepts shared links and rejects deceptive hosts and wrong content types', () => {
  assert.equal(spotifyUri('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc'), 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(spotifyUri('https://open.spotify.com/intl-fr/playlist/37i9dQZF1DXcBWIGoYBM5M'), 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(spotifyUri('https://open.spotify.com.evil.test/playlist/37i9dQZF1DXcBWIGoYBM5M'), null);
  assert.equal(spotifyUri('spotify:track:2JRo0gjbX4GrCqBYdRohoo'), null);
  assert.deepEqual(youtubeSource('https://music.youtube.com/playlist?list=PLabcdefghijklmno'), { playlist: 'PLabcdefghijklmno' });
  assert.deepEqual(youtubeSource('https://youtu.be/M7lc1UVf-VE'), { video: 'M7lc1UVf-VE' });
  assert.equal(youtubeSource('https://youtube.com.evil.test/watch?v=M7lc1UVf-VE'), null);
  assert.equal(youtubeSource('javascript:alert(1)'), null);
});

test('reordering preserves the active item identity and moves in both directions', () => {
  const sets = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(moveSet(sets, 'a', 'c').map(s => s.id), ['b', 'c', 'a']);
  assert.deepEqual(moveSet(sets, 'c', 'a').map(s => s.id), ['c', 'a', 'b']);
  assert.deepEqual(sets.map(s => s.id), ['a', 'b', 'c']);
});

test('times format as minutes and seconds, with a placeholder for unknown values', () => {
  assert.equal(formatTime(0), '0:00'); assert.equal(formatTime(61.9), '1:01'); assert.equal(formatTime(3725), '62:05');
  assert.equal(formatTime(NaN), '–:––'); assert.equal(formatTime(-1), '–:––');
});

import { startEstimates } from '../core.mjs';
const runningOrder = [
  { id:'a', source:'pause', title:'23:55–00:05 · Live' },
  { id:'b', source:'file', title:'00:05–01:05 · Planned' },
  { id:'c', source:'spotify' },
  { id:'d', source:'pending', title:'01:15–02:00 · Planned' },
  { id:'e', source:'file' }
];
const durations = { b:{duration:120}, c:{duration:90} };
test('project through midnight, manual pauses and missing sets using actual audio first', () => {
  const times = startEstimates(runningOrder, durations, {breakSeconds:5}, 0);
  assert.deepEqual([...times.values()].map(t=>t.at), [0,600000,725000,815000,3515000]);
  assert.equal(times.get('b').planned,false);
  assert.equal(times.get('d').planned,true);
});
test('paused playback shifts estimates, a countdown has a fixed end and a hold projects from now', () => {
  const next = (engine, now) => startEstimates(runningOrder, durations, {setId:'b',breakSeconds:5,...engine}, now);
  assert.equal(next({phase:'paused',setRemaining:20},10000).get('c').at,35000);
  assert.equal(next({phase:'break',breakUntil:18000},10000).get('c').at,18000);
  assert.equal(next({phase:'hold',setId:'a'},10000).get('b').at,10000);
  assert.equal(next({phase:'playing',setRemaining:10},0).has('b'),false);
});
test('unknown lengths give a lower bound instead of hiding later sets', () => {
  const times = startEstimates(runningOrder, {}, {}, 0);
  assert.equal(times.get('d').earliest,true);
});
