import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { statSync } from 'node:fs';
import path from 'node:path';

const run = promisify(execFile);
const rate = 22050;
const invalid = message => Object.assign(new Error(message), { status: 400 });

export function scriptFor(set) {
  const custom = String(set.introText || '').trim();
  const name = String(set.dj || '').trim();
  if (!name || custom.length > 160 || name.length > 80) throw invalid('Check the DJ name and announcement length.');
  const script = custom || 'Introducing... ' + name.replace(/^DJ\s+/i, 'Dee Jay... ') + '.';
  if (/[\[\]\x00-\x1f]/.test(script)) throw invalid('Use plain speech without brackets or line breaks.');
  return script;
}

// Dark Electro Mid. Resample the mono speech, add warmth and modulation,
// then mix stereo delay and eight short, decaying reflections per side.
export function mix(input) {
  let offset = 12;
  while (offset + 8 <= input.length && input.toString('ascii', offset, offset + 4) !== 'data') {
    const size = input.readUInt32LE(offset + 4);
    offset += 8 + size + size % 2;
  }
  const bytes = input.readUInt32LE(offset + 4);
  if (!bytes || bytes > rate * 60 || offset + 8 + bytes > input.length) throw invalid('Use a shorter spoken introduction.');
  const raw = new Int16Array(input.buffer, input.byteOffset + offset + 8, bytes / 2);
  const count = Math.floor(raw.length / .825);
  const voice = new Float32Array(count + Math.floor(rate * 1.78));
  let peak = 0, low = 0;
  for (const sample of raw) peak = Math.max(peak, Math.abs(sample));
  if (peak < 100) throw invalid('No speech detected. Check the Daniel voice on this Mac.');
  for (let i = 0; i < count; i++) {
    const pos = i * .825, index = Math.floor(pos);
    const v = (raw[index] + ((raw[index + 1] ?? raw[index]) - raw[index]) * (pos - index)) / peak;
    low += .065 * (v - low);
    voice[i] = Math.tanh(1.97 * v + .17 * low) * (.925 + .075 * Math.cos(2 * Math.PI * 31 * i / rate));
  }
  const stereo = new Float32Array(voice.length * 2);
  peak = 0;
  for (let side = 0; side < 2; side++) {
    const delayed = voice.slice(), delay = Math.floor(rate * (.28 + side * .017));
    for (let i = delay; i < voice.length; i++) delayed[i] += .275 * delayed[i - delay];
    const out = delayed.slice();
    for (let k = 0; k < 8; k++) {
      const ring = new Float32Array(Math.floor(rate * (.032 + .005 * k + .004 * Math.random())));
      for (let i = 0; i < voice.length; i++) {
        const j = i % ring.length, echo = ring[j];
        ring[j] = delayed[i] + .695 * echo;
        out[i] += .057 * echo;
      }
    }
    for (let i = 0; i < out.length; i++) {
      stereo[i * 2 + side] = out[i];
      peak = Math.max(peak, Math.abs(out[i]));
    }
  }
  const wav = Buffer.alloc(44 + stereo.length * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 4, 28);
  wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < stereo.length; i++) wav.writeInt16LE(Math.round(27200 * stereo[i] / peak), 44 + i * 2);
  return wav;
}

export function announcements(dataDir) {
  const dir = path.join(dataDir, 'announcements');
  const file = key => path.join(dir, key + '.wav');
  const keyFor = set => createHash('sha256').update('mid1:' + scriptFor(set)).digest('hex');
  function info(set) {
    const key = keyFor(set);
    const size = statSync(file(key), { throwIfNoEntry: false })?.size;
    if (!(size > 44)) throw invalid('Preview the announcement to prepare it on this Mac.');
    return { key, duration: (size - 44) / (rate * 4) };
  }
  async function prepare(set) {
    const key = keyFor(set);
    try { return info(set); } catch { /* render missing clip */ }
    await mkdir(dir, { recursive: true });
    const tmp = await mkdtemp(path.join(dir, 'render-'));
    try {
      const speech = path.join(tmp, 'speech.txt'), raw = path.join(tmp, 'dry.wav');
      await writeFile(speech, scriptFor(set));
      await run('/usr/bin/say', ['-v','Daniel','-r','115','-f',speech,'-o',tmp+'/voice.aiff'], { timeout: 15000 });
      await run('/usr/bin/afconvert', ['-f','WAVE','-d','LEI16@22050','-c','1',tmp+'/voice.aiff',raw], { timeout: 10000 });
      await writeFile(tmp+'/mid.wav', mix(await readFile(raw)));
      await rename(tmp+'/mid.wav', file(key));
      return info(set);
    } catch (error) {
      if (error.status) throw error;
      throw invalid('Cannot render the announcement. Check the Daniel voice on macOS.');
    } finally { await rm(tmp, { recursive: true, force: true }); }
  }
  async function play(set, signal, volume) {
    const { key, duration } = info(set);
    const gain = Math.max(0, Math.min(1, (volume ?? 100) / 100)) * set.introVolume / 100;
    const child = run('/usr/bin/afplay', ['-v',String(gain),file(key)], { timeout: Math.ceil(duration * 1000 + 4000) });
    const stop = () => child.child.kill();
    signal.addEventListener('abort', stop, { once: true });
    try { await child; } finally { signal.removeEventListener('abort', stop); }
  }
  return { info, prepare, play, file };
}
