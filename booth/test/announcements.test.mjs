import test from 'node:test';
import assert from 'node:assert/strict';
import { scriptFor } from '../announcements.mjs';
import { startEstimates } from '../core.mjs';

test('intro follows the DJ unless custom text is provided and rejects speech commands', () => {
  assert.equal(scriptFor({dj:'DJ Simba Surprise'}), 'Introducing... Dee Jay... Simba Surprise.');
  assert.equal(scriptFor({dj:'DJ', introText:'Welcome back!'}), 'Welcome back!');
  assert.throws(() => scriptFor({dj:'[[slnc 3000]]'}));
});

test('intro shifts music start and later estimates once', () => {
  const sets = [{id:'a',announce:true,introSeconds:6},{id:'b'}];
  const meta = {a:{duration:60},b:{duration:10}};
  const eta = startEstimates(sets, meta, {}, 0);
  assert.equal(eta.get('a').at,6000);
  assert.equal(eta.get('b').at,66000);
  assert.equal(startEstimates(sets, meta, {announcing:true,loadingSetId:'a',introUntil:6000},3000).get('b').at,66000);
});
