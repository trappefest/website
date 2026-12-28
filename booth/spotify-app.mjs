// Drives the official Spotify desktop app through AppleScript. At the festival it
// plays what the host downloaded in Spotify; Booth never handles Spotify audio.
import { execFile } from 'node:child_process';
import path from 'node:path';

const TRACK = /^[A-Za-z0-9]{22}$/;
const PLAYLIST = /^spotify:playlist:[A-Za-z0-9]{22}$/;
const failure = message => Object.assign(new Error(message), { status: 502 });

function explain(text, timedOut = false) {
  if (timedOut) {
    return failure('Spotify did not answer in time. If macOS is asking whether Booth may control Spotify, click OK, then retry. Otherwise check that Spotify is open and signed in.');
  }
  if (/-1743|not authori[sz]ed/i.test(text)) {
    return failure('macOS has not allowed Booth to control Spotify. Allow it in System Settings → Privacy & Security → Automation (for the app running Booth), then retry.');
  }
  return failure('Spotify did not respond. Check that the Spotify app is installed and signed in.');
}

export function osascript(script, timeout = 10000) {
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-e', script], { timeout }, (error, stdout, stderr) => {
      if (error) reject(explain(`${stderr} ${error.message}`, error.killed)); else resolve(stdout.trim());
    });
  });
}

const quietly = (command, args) => new Promise(resolve => execFile(command, args, { timeout: 3000 }, (error, out) => resolve(error ? '' : String(out).trim())));
// The app in front, read with macOS's lsappinfo (no extra permission needed).
async function frontApp() {
  const asn = await quietly('lsappinfo', ['front']);
  if (!asn) return '';
  return /"LSBundlePath"="([^"]+)"/.exec(await quietly('lsappinfo', ['info', '-only', 'bundlepath', asn]))?.[1] || '';
}
const FOCUS = { front: frontApp, reopen: app => quietly('open', ['-a', app]), watchFor: 6000, settle: 180, every: 50,
  log: message => console.log(message) };
const appName = app => path.basename(app, '.app');

export class SpotifyApp {
  constructor(run = osascript, open = uri => new Promise((resolve, reject) => execFile('open', [uri], error => error ? reject(explain(error.message)) : resolve())), focus = {}) {
    this.run = run; this.openUri = open; this.focus = { ...FOCUS, ...focus };
  }
  tell(lines) { return this.run(`tell application "Spotify"\n${lines}\nend tell`); }
  // Starting a track or playlist brings Spotify to the front (Spotify does this;
  // no other command does). Booth then returns to the app the host was using,
  // but only once Spotify has finished coming forward: switching back sooner
  // makes the two apps fight, which flickers. It switches back once at most. If
  // Spotify was already in front, or the host has moved on to another app, nothing changes.
  returnTo(app) {
    const deadline = Date.now() + this.focus.watchFor;
    let since = null;
    const check = async () => {
      const now = await this.focus.front().catch(() => '');
      if (now.includes('Spotify.app')) {
        since ??= Date.now();
        if (Date.now() - since >= this.focus.settle) {
          await this.focus.reopen(app);
          this.focus.log(`Spotify came to the front; switched back to ${appName(app)}.`);
          return; // Once only: if the host then opens Spotify, it stays.
        }
      } else since = null;
      if (Date.now() < deadline) setTimeout(() => check().catch(() => {}), this.focus.every).unref?.();
    };
    check().catch(() => {});
  }
  // One call returns everything Booth watches. Position is whole milliseconds,
  // so the output never depends on the Mac's decimal separator.
  async status() {
    const out = await this.run(`if application "Spotify" is not running then return "not-running"
tell application "Spotify"
  set s to player state as string
  if s is "stopped" then return "stopped"
  set t to current track
  return s & tab & (id of t) & tab & ((player position * 1000) as integer) & tab & (duration of t) & tab & (shuffling as string) & tab & (repeating as string) & tab & (name of t)
end tell`);
    if (out === 'not-running') return { running: false, state: 'stopped' };
    if (out === 'stopped') return { running: true, state: 'stopped' };
    const [state, uri, position, duration, shuffling, repeating, ...name] = out.split('\t');
    return { running: true, state, id: String(uri).split(':').at(-1), position: Number(position) / 1000,
      duration: Number(duration) / 1000, shuffling: shuffling === 'true', repeating: repeating === 'true', name: name.join('\t') };
  }
  // Use the desktop queue for shuffled sets so each track can advance in the background.
  async setup(volume, shuffle = false) {
    await this.tell(`set shuffling to ${shuffle ? 'true' : 'false'}\nset repeating to false${Number.isFinite(volume) ? `\nset sound volume to ${Math.round(Math.max(0, Math.min(100, volume)))}` : ''}`);
  }
  // Returns whether `position` was applied already.
  async play(trackId, context, position = 0, { localOnly = false } = {}) {
    if (!TRACK.test(trackId) || !PLAYLIST.test(context)) throw failure('Invalid Spotify track or playlist.');
    // Online: start it through Spotify's servers, which leaves the app in the background.
    if (!localOnly && this.web?.state.connected) {
      try { await this.web.play({ context, trackId, position }); this.startedRemotely = true; return { positioned: true }; }
      catch { /* Offline, or Spotify refused: start it through the app below. */ }
    }
    this.startedRemotely = false;
    const before = await this.focus.front().catch(() => '');
    await this.tell(`play track "spotify:track:${trackId}" in context "${context}"`);
    if (before && !before.includes('Spotify.app')) this.returnTo(before);
    return { positioned: false };
  }
  pause() { return this.tell('pause'); }
  next() { return this.tell('next track'); }
  previous() { return this.tell('previous track'); }
  resume() { return this.tell('play'); }
  seek(seconds) { return this.tell(`set player position to ${Math.max(0, Number(seconds) || 0).toFixed(1)}`); }
  setVolume(volume) { return this.tell(`set sound volume to ${Math.round(Math.max(0, Math.min(100, Number(volume) || 0)))}`); }
  async volume() { return Number(await this.tell('return sound volume')); }
  // Opens the playlist so the host can switch on Download. Needs no Automation permission.
  open(context) {
    if (!PLAYLIST.test(context)) throw failure('Invalid Spotify playlist.');
    return this.openUri(context);
  }
}
