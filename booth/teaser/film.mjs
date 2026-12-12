// Films the Booth teaser: a fresh demo copy of Booth (the real lineup, offline
// mode, port 4318) driven in headless Chrome at phone size, recorded at
// 1080×1920, then cut together with ffmpeg. Your own Booth and data are never
// touched: the demo copy gets copies of the lineup files and links to the audio.
//
//   node teaser/film.mjs                 → teaser/out/booth-teaser-silent.mp4
//   node teaser/film.mjs --music track.mp3 [--music-start 12.5 | --drop 38.5] [--outro-hold 1.5]
//                                         → teaser/out/booth-teaser.mp4
//   add --reuse to re-edit the last recording without filming again, --out name.mp4 to name it.
import { spawn, execFile } from 'node:child_process';
import { mkdir, rm, writeFile, copyFile, symlink, readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOOTH = path.dirname(HERE);
const SOURCE = path.join(BOOTH, '.data');
const WORK = process.env.TEASER_WORK || path.join(os.tmpdir(), 'booth-teaser');
const OUT = path.join(HERE, 'out');
const PORT = 4318, DEBUG_PORT = 9339;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const VIEW = { width: 432, height: 768, scale: 2.5 }; // → 1080×1920
const FPS = 30;
const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const run = (cmd, list) => new Promise((resolve, reject) => execFile(cmd, list, { maxBuffer: 1 << 26 }, (error, out, err) => error ? reject(new Error(`${cmd} failed: ${err || error.message}`)) : resolve(out)));
const children = [];
process.on('exit', () => children.forEach(child => child.kill()));

// ---- Demo copy of Booth ---------------------------------------------------
async function demoData() {
  const dir = path.join(WORK, 'data');
  await rm(dir, { recursive: true, force: true });
  await mkdir(path.join(dir, 'audio'), { recursive: true });
  await mkdir(path.join(dir, 'offline', 'youtube'), { recursive: true });
  for (const file of ['lineup.json', 'offline.json', 'settings.json']) if (existsSync(path.join(SOURCE, file))) await copyFile(path.join(SOURCE, file), path.join(dir, file));
  // Linked, not copied (gigabytes). Booth writes its sound check file itself, so that one is not linked.
  for (const file of await readdir(path.join(SOURCE, 'audio'))) if (file !== 'booth-soundcheck.wav') await symlink(path.join(SOURCE, 'audio', file), path.join(dir, 'audio', file));
  for (const file of await readdir(path.join(SOURCE, 'offline', 'youtube')).catch(() => [])) await symlink(path.join(SOURCE, 'offline', 'youtube', file), path.join(dir, 'offline', 'youtube', file));
  return dir;
}
async function startBooth(dataDir) {
  const server = spawn(process.execPath, ['server.mjs'], { cwd: BOOTH, env: { ...process.env, PORT: String(PORT), BOOTH_DATA_DIR: dataDir, BOOTH_OFFLINE: '1' }, stdio: 'ignore' });
  children.push(server);
  for (let i = 0; i < 50; i++) {
    if (await fetch(`http://127.0.0.1:${PORT}/booth/`).then(r => r.ok, () => false)) return;
    await sleep(200);
  }
  throw new Error(`The demo Booth did not start on port ${PORT}.`);
}

// ---- Chrome, through the DevTools protocol (no extra packages) ------------
async function startChrome() {
  const profile = path.join(WORK, 'chrome');
  await rm(profile, { recursive: true, force: true });
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`,
    '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--hide-scrollbars', '--no-first-run',
    `--window-size=${VIEW.width},${VIEW.height}`, 'about:blank'], { stdio: 'ignore' });
  children.push(chrome);
  let targets = [];
  for (let i = 0; i < 50 && !targets.length; i++) {
    targets = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then(r => r.json(), () => []).then(list => list.filter(t => t.type === 'page'));
    if (!targets.length) await sleep(200);
  }
  if (!targets.length) throw new Error('Chrome did not start.');
  const cdp = new CDP(targets[0].webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: VIEW.width, height: VIEW.height, deviceScaleFactor: VIEW.scale, mobile: false });
  return cdp;
}
class CDP {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); this.handlers = new Map(); }
  open() {
    this.ws = new WebSocket(this.url);
    this.ws.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const waiting = this.pending.get(message.id); this.pending.delete(message.id);
        if (message.error) waiting.reject(new Error(`${waiting.method}: ${message.error.message}`)); else waiting.resolve(message.result);
      } else for (const handler of this.handlers.get(message.method) || []) handler(message.params);
    };
    return new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
  }
  on(method, handler) {
    const list = this.handlers.get(method) || []; list.push(handler); this.handlers.set(method, list);
    return () => list.splice(list.indexOf(handler), 1);
  }
  once(method) { return new Promise(resolve => { const off = this.on(method, params => { off(); resolve(params); }); }); }
}

// ---- Camera helpers, injected into each page ------------------------------
const HELPERS = String.raw`
window.__film = (() => {
  const style = document.createElement('style');
  style.textContent = [
    '.film-cap{position:fixed;left:22px;right:22px;bottom:var(--cap-bottom,44px);z-index:2147483647;display:flex;flex-direction:column;align-items:flex-start;gap:9px;pointer-events:none}',
    '.film-cap i{font:600 12px/1 "SFMono-Regular",Menlo,monospace;font-style:normal;letter-spacing:2.4px;color:#f3efe5;background:#242723;padding:8px 11px;border-radius:3px;transform:rotate(-2deg);animation:filmIn .38s cubic-bezier(.2,1.4,.4,1) both}',
    '.film-cap b{display:block;font:850 40px/1.02 -apple-system,BlinkMacSystemFont,sans-serif;letter-spacing:-1.3px;color:#fff7ec;background:#df5734;padding:11px 17px 13px;border-radius:5px;box-shadow:0 14px 34px #0005;transform:rotate(-2deg);white-space:pre-line;animation:filmIn .42s .07s cubic-bezier(.2,1.4,.4,1) both}',
    '.film-cap.out i,.film-cap.out b{animation:filmOut .2s ease both}',
    '@keyframes filmIn{from{opacity:0;transform:translateY(26px) rotate(-2deg) scale(.86)}}',
    '@keyframes filmOut{to{opacity:0;transform:translateY(12px) rotate(-2deg) scale(.95)}}',
    '.film-tap{position:fixed;z-index:2147483646;width:54px;height:54px;margin:-27px 0 0 -27px;border-radius:50%;border:3px solid #df5734;background:#df573433;pointer-events:none;animation:filmTap .6s ease-out forwards}',
    '@keyframes filmTap{0%{transform:scale(.35);opacity:1}100%{transform:scale(1.5);opacity:0}}',
    '.film-glow{border-radius:4px;animation:filmGlow .9s ease-in-out 2}',
    '@keyframes filmGlow{50%{background:#df573433;box-shadow:0 0 0 5px #df573433}}',
  ].join('');
  document.documentElement.append(style);
  const find = (selector, dj) => {
    if (!dj) return document.querySelector(selector);
    const row = [...document.querySelectorAll('.set-row')].find(r => r.querySelector('.set-dj')?.textContent === dj);
    return row && (selector && !row.matches(selector) ? row.querySelector(selector) : row);
  };
  const ease = t => t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  let caption;
  return {
    rect(selector, dj) { const el = find(selector, dj); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, pageY: r.top + scrollY }; },
    scrollTo(y, ms) {
      const from = scrollY, to = Math.max(0, Math.min(y, document.documentElement.scrollHeight - innerHeight)), start = performance.now();
      return new Promise(resolve => { const step = now => { const t = Math.min(1, (now - start) / ms); scrollTo(0, from + (to - from) * ease(t)); t < 1 ? requestAnimationFrame(step) : resolve(); }; requestAnimationFrame(step); });
    },
    tap(x, y) { const dot = document.createElement('div'); dot.className = 'film-tap'; dot.style.left = x + 'px'; dot.style.top = y + 'px'; document.documentElement.append(dot); setTimeout(() => dot.remove(), 700); },
    caption(kicker, text, bottom = 44) {
      if (caption) { const old = caption; old.classList.add('out'); setTimeout(() => old.remove(), 220); }
      caption = document.createElement('div'); caption.className = 'film-cap'; caption.style.setProperty('--cap-bottom', bottom + 'px');
      caption.innerHTML = (kicker ? '<i></i>' : '') + '<b></b>';
      if (kicker) caption.querySelector('i').textContent = kicker;
      caption.querySelector('b').textContent = text;
      document.documentElement.append(caption);
    },
    clear() { if (caption) { const old = caption; caption = null; old.classList.add('out'); setTimeout(() => old.remove(), 220); } },
    glow(selector) { for (const el of document.querySelectorAll(selector)) { el.classList.remove('film-glow'); void el.offsetWidth; el.classList.add('film-glow'); setTimeout(() => el.classList.remove('film-glow'), 1900); } },
    // Camera move: scales the page and brings the element to the middle of the screen.
    zoom(scale, selector, ms) {
      const body = document.body;
      let move = 'none';
      if (selector && scale !== 1) {
        const r = document.querySelector(selector).getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + scrollY + r.height / 2;
        move = 'translate(' + (innerWidth / 2 - scale * x) + 'px,' + (innerHeight * .4 + scrollY - scale * y) + 'px) scale(' + scale + ')';
      }
      body.style.transformOrigin = '0 0';
      body.style.transition = 'transform ' + ms + 'ms cubic-bezier(.45,0,.2,1)';
      body.style.transform = move;
    },
  };
})(); true`;

function director(cdp) {
  const ev = async expression => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(`In page: ${exceptionDetails.exception?.description || exceptionDetails.text}`);
    return result.value;
  };
  const js = value => JSON.stringify(value);
  const d = {
    ev,
    async go(url) { const loaded = cdp.once('Page.loadEventFired'); await cdp.send('Page.navigate', { url }); await loaded; await ev(HELPERS); },
    async waitFor(expression, ms = 15000, label = expression) {
      const until = Date.now() + ms;
      while (Date.now() < until) { if (await ev(expression)) return; await sleep(100); }
      throw new Error(`Timed out waiting for: ${label}`);
    },
    rect: (selector, dj) => ev(`__film.rect(${js(selector)}, ${js(dj)})`),
    scrollTo: (y, ms = 900) => ev(`__film.scrollTo(${y}, ${ms})`),
    async scrollToShow(selector, dj, fromTop, ms) { const r = await d.rect(selector, dj); if (!r) throw new Error(`Not on the page: ${selector} ${dj || ''}`); await d.scrollTo(r.pageY - fromTop, ms); },
    caption: (kicker, text, bottom) => ev(`__film.caption(${js(kicker)}, ${js(text)}, ${js(bottom)})`),
    clear: () => ev('__film.clear()'),
    glow: selector => ev(`__film.glow(${js(selector)})`),
    zoom: (scale, selector, ms = 900) => ev(`__film.zoom(${scale}, ${js(selector)}, ${ms})`),
    async tap(selector, dj) {
      const r = await d.rect(selector, dj);
      if (!r) throw new Error(`Not on the page: ${selector} ${dj || ''}`);
      const x = r.x + r.w / 2, y = r.y + r.h / 2;
      await ev(`__film.tap(${x}, ${y})`);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await sleep(60);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    },
    async type(text, every = 140) { for (const c of text) { await cdp.send('Input.insertText', { text: c }); await sleep(every); } },
  };
  return d;
}

// ---- Recording ------------------------------------------------------------
async function shot(cdp, name, action) {
  const dir = path.join(WORK, 'shots', name);
  await rm(dir, { recursive: true, force: true }); await mkdir(dir, { recursive: true });
  const frames = [], writes = [];
  const off = cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    const file = path.join(dir, `${String(frames.length).padStart(5, '0')}.jpg`);
    frames.push({ file, t: metadata.timestamp });
    writes.push(writeFile(file, Buffer.from(data, 'base64')));
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: VIEW.width * VIEW.scale, maxHeight: VIEW.height * VIEW.scale, everyNthFrame: 1 });
  const started = Date.now() / 1000;
  await action();
  const ended = Date.now() / 1000;
  await cdp.send('Page.stopScreencast'); off(); await Promise.all(writes);
  if (!frames.length) throw new Error(`No frames recorded for ${name}.`);
  // Frames arrive only when something changes; each one is held until the next.
  frames[0].t = Math.min(frames[0].t, started);
  const list = frames.map((frame, i) => `file '${frame.file}'\nduration ${Math.max(0.001, (frames[i + 1]?.t ?? ended) - frame.t).toFixed(4)}`).join('\n') + `\nfile '${frames.at(-1).file}'\n`;
  await writeFile(path.join(dir, 'frames.txt'), list);
  const video = path.join(WORK, 'shots', `${name}.mp4`);
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'frames.txt'),
    '-vf', `fps=${FPS},scale=1080:1920:flags=lanczos,setsar=1,format=yuv420p`, '-c:v', 'libx264', '-preset', 'medium', '-crf', '17', video]);
  console.log(`  ${name}: ${(ended - started).toFixed(1)} s, ${frames.length} frames`);
  return { name, video, duration: ended - started };
}

// ---- The teaser -----------------------------------------------------------
async function film() {
  await mkdir(WORK, { recursive: true }); await mkdir(OUT, { recursive: true });
  console.log('Starting a demo copy of Booth and Chrome…');
  await startBooth(await demoData());
  const cdp = await startChrome();
  const d = director(cdp);
  const titles = `file://${path.join(HERE, 'titles.html')}`;
  const booth = `http://127.0.0.1:${PORT}/booth/`;
  const shots = [];
  const lineup = JSON.parse(await readFile(path.join(SOURCE, 'lineup.json'), 'utf8')).sets;
  const playable = lineup.find(s => s.source === 'youtube') || lineup.find(s => s.source === 'file');

  console.log('Recording…');
  await d.go(`${titles}#intro`);
  shots.push(await shot(cdp, '1-intro', async () => { await d.ev('go()'); await sleep(3000); }));

  await d.go(booth);
  await d.waitFor(`document.querySelectorAll('.set-row').length > 0 && [...document.querySelectorAll('.set-eta')].some(e => !e.hidden && e.textContent)`, 15000, 'the lineup');
  await d.waitFor(`!document.querySelector('#play-pause').disabled`, 15000, 'this page to have control');
  await sleep(800);

  shots.push(await shot(cdp, '2-lineup', async () => {
    await sleep(300);
    await d.caption('SPOTIFY · YOUTUBE · MP3', 'Every DJ.\nOne booth.');
    await d.scrollToShow('.set-row', null, 150, 1300);
    await sleep(200); await d.glow('.source-badge');
    await sleep(2100);
  }));

  shots.push(await shot(cdp, '3-start-times', async () => {
    await d.caption('ESTIMATED START TIMES', 'Know when\nyou’re on.');
    await sleep(250); await d.glow('.set-eta:not([hidden])');
    await sleep(2600);
  }));

  shots.push(await shot(cdp, '4-break', async () => {
    await d.scrollToShow('#break-seconds', null, 170, 700);
    await d.caption('BREAK BETWEEN SETS', 'Need a\nbreather?');
    await sleep(400);
    await d.tap('#break-seconds');
    await d.ev(`document.querySelector('#break-seconds').select(); true`);
    await sleep(250);
    await d.type('300');
    await sleep(250);
    await d.ev(`document.querySelector('#break-seconds').blur(); true`);
    await sleep(300);
    await d.caption('5-MINUTE BREAKS', 'Times update\nlive.', 104);
    await d.glow('.set-eta:not([hidden])');
    await sleep(2000);
  }));

  shots.push(await shot(cdp, '5-play', async () => {
    await d.clear();
    await d.scrollToShow('.set-row', playable.dj, 640, 500);
    await sleep(200);
    await d.tap('.row-play', playable.dj);
    await d.waitFor(`document.querySelector('.deck')?.classList.contains('is-playing')`, 15000, 'the set to play');
    await d.scrollTo(0, 900);
    await d.zoom(2, '.record', 1100);
    await d.caption('PRESS PLAY', 'Drop the\nneedle.');
    await sleep(2600);
  }));

  shots.push(await shot(cdp, '6-skip', async () => {
    await d.zoom(1, null, 700);
    await d.clear();
    await sleep(750);
    await d.caption('TRACK CONTROLS', 'Skip a track.');
    await sleep(300);
    const before = await d.ev(`document.querySelector('#track-name').textContent`);
    await d.tap('#next-track');
    await d.waitFor(`document.querySelector('#track-name').textContent !== ${JSON.stringify(before)} && document.querySelector('.deck').classList.contains('is-playing')`, 15000, 'the next track');
    await d.glow('#track-name');
    await sleep(1700);
  }));

  shots.push(await shot(cdp, '7-next-dj', async () => {
    await d.caption('SET CONTROLS', 'Next DJ,\nyou’re up.');
    await sleep(400);
    const before = await d.ev(`document.querySelector('#now-dj').textContent`);
    await d.tap('#next-set');
    await d.waitFor(`document.querySelector('#now-dj').textContent !== ${JSON.stringify(before)}`, 15000, 'the next DJ');
    await d.glow('#now-dj');
    await sleep(2000);
  }));

  shots.push(await shot(cdp, '8-offline', async () => {
    await d.clear();
    await d.scrollToShow('.connection-card', null, 400, 1000);
    await d.caption('NO SIGNAL? NO PROBLEM.', 'Plays fully\noffline.');
    await sleep(300); await d.glow('.set-readiness.ready'); await d.glow('.connection-card');
    await sleep(2400);
  }));

  await d.go(`${titles}#outro`);
  shots.push(await shot(cdp, '9-outro', async () => { await d.ev('go()'); await sleep(3000); }));
  return shots;
}

// ---- Edit -----------------------------------------------------------------
// Intro and outro cross-fade in and out; the app shots, recorded back to back, are cut together.
// --drop 38.5 starts the music so that moment of the track lands as the outro
// appears; --outro-hold 1.5 keeps the end card up longer.
async function edit(shots, music, { musicStart = 0, drop, hold = 0 } = {}) {
  const fade = 0.4;
  const [intro, ...rest] = shots, outro = rest.pop();
  const inputs = shots.flatMap(s => ['-i', s.video]);
  const app = rest.map((_, i) => `[${i + 1}:v]`).join('') + `concat=n=${rest.length}:v=1:a=0,settb=1/${FPS}[app]`;
  const appLength = rest.reduce((sum, s) => sum + s.duration, 0);
  const first = intro.duration - fade, second = first + appLength - fade;
  const total = second + outro.duration + hold;
  if (Number.isFinite(drop)) musicStart = Math.max(0, drop - (second + fade));
  const padding = hold ? `,tpad=stop_mode=clone:stop_duration=${hold}` : '';
  let graph = `[0:v]settb=1/${FPS}[intro];${app};[${shots.length - 1}:v]settb=1/${FPS}${padding}[outro];` +
    `[intro][app]xfade=transition=fade:duration=${fade}:offset=${first.toFixed(3)}[a];` +
    `[a][outro]xfade=transition=fade:duration=${fade}:offset=${second.toFixed(3)},format=yuv420p[v]`;
  const out = path.join(OUT, music ? 'booth-teaser.mp4' : 'booth-teaser-silent.mp4');
  const list = ['-y', '-loglevel', 'error', ...inputs];
  if (music) {
    list.push('-ss', String(musicStart), '-i', music);
    graph += `;[${shots.length}:a]atrim=duration=${total.toFixed(3)},afade=t=in:d=0.15,afade=t=out:st=${(total - 1.8).toFixed(3)}:d=1.8,asetpts=PTS-STARTPTS[aud]`;
  }
  list.push('-filter_complex', graph, '-map', '[v]', ...(music ? ['-map', '[aud]', '-c:a', 'aac', '-b:a', '256k'] : []),
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-movflags', '+faststart', out);
  await run('ffmpeg', list);
  console.log(`\n${out} (${total.toFixed(1)} s${music ? `, music from ${musicStart.toFixed(2)} s` : ''})`);
  return out;
}

// --reuse re-edits the last recording (to try other music) without filming again.
async function recorded() {
  const dir = path.join(WORK, 'shots');
  const files = (await readdir(dir).catch(() => [])).filter(f => f.endsWith('.mp4')).sort();
  if (!files.length) throw new Error('Nothing recorded yet: run without --reuse first.');
  return Promise.all(files.map(async file => ({ name: file, video: path.join(dir, file),
    duration: Number(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(dir, file)])) })));
}
const shots = args.includes('--reuse') ? await recorded() : await film();
const name = option('--out');
const out = await edit(shots, option('--music'), { musicStart: Number(option('--music-start') || 0),
  drop: option('--drop') === undefined ? undefined : Number(option('--drop')), hold: Number(option('--outro-hold') || 0) });
if (name) { const { rename } = await import('node:fs/promises'); await rename(out, path.join(OUT, name)); console.log(`→ ${path.join(OUT, name)}`); }
process.exit(0);
