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
