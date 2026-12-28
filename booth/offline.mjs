import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { youtubeSource } from './core.mjs';

const issue = message => Object.assign(new Error(message), { status: 502 });
const busy = message => Object.assign(new Error(message), { status: 409 });
export const sourceKey = set => JSON.stringify([set.source, set.url, set.file, set.finalTrack]);
const AUDIO = /^[\w-]{11}\.(m4a|webm|mp4|mp3|opus|ogg)$/;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 'S'}`;

function run(binary, args, { timeout, signal, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout, signal, maxBuffer }, (error, stdout, stderr) => error ? reject(Object.assign(error, { stderr })) : resolve(stdout));
  });
}

// Where each set's music comes from. Online, nothing needs preparing: Spotify
// track lists are read when a set starts, and YouTube audio streams. For the
// offline festival, "Prepare offline" saves the track lists and downloads the
// YouTube audio (Spotify audio is downloaded in the Spotify app itself), and
// "Check offline" proves it all plays without internet.
export class OfflineLibrary extends EventEmitter {
  constructor({ dataDir, root, getLineup, musicAssistant, spotify, isPlaying = () => false, tools = {} }) {
    super();
    this.dataDir = dataDir; this.getLineup = getLineup; this.musicAssistant = musicAssistant; this.spotify = spotify; this.isPlaying = isPlaying;
    const runtime = path.resolve(root, './music-assistant-trial/.runtime/youtube-probe/bin/yt-dlp');
    this.tools = { ytdlp: existsSync(runtime) ? runtime : 'yt-dlp', deno: existsSync(path.join(root, '.runtime/node_modules/.bin/deno')) ? path.join(root, '.runtime/node_modules/.bin/deno') : '/opt/homebrew/bin/deno', ffprobe: 'ffprobe',
      online: async () => {
        try { await fetch('https://open.spotify.com/', { method: 'HEAD', signal: AbortSignal.timeout(3000) }); return true; }
        catch { return false; }
      }, ...tools };
    this.file = path.join(dataDir, 'offline.json');
    this.youtubeDir = path.join(dataDir, 'offline', 'youtube');
    this.data = { sets: {} }; this.files = new Map(); this.job = null;
    this.streams = new Map(); this.upNext = new Map(); this.lengthTried = new Set();
  }
  // Total playing time of a set in seconds (what will actually play), or null if not known yet.
  duration(set) {
    if (set.source === 'soundcheck') return 4;
    const saved = this.data.sets[set.id];
    if (set.source === 'file') return saved?.sourceKey === sourceKey(set) && saved.duration || null;
    const entry = this.manifest(set);
    if (!entry) return null;
    const missing = new Set(entry.check?.missing || []);
    return entry.tracks.filter(t => t.available && !missing.has(t.id)).reduce((sum, t) => sum + (t.duration || 0), 0) || null;
  }
  // Learns set lengths in the background, so start times can be estimated: file
  // lengths on this laptop, track lists while online. Nothing is downloaded here.
  fillLengths() {
    if (this.filling) { this.fillAgain = true; return this.filling; }
    this.filling = (async () => {
      do {
        this.fillAgain = false;
        for (const set of this.getLineup().sets) {
          if (this.job) return;
          const key = `${set.id}|${sourceKey(set)}`;
          if (this.duration(set) !== null || this.lengthTried.has(key)) continue;
          if (set.source === 'spotify' && !this.musicAssistant.state.connected && !this.spotify?.web?.state.connected) continue; // Tried again once it is reachable.
          if (['spotify', 'youtube'].includes(set.source) && !await this.isOnline()) continue;
          this.lengthTried.add(key);
          try {
            if (set.source === 'file') await this.prepareFile(set);
            else if (set.source === 'spotify') await this.prepareSpotify(set);
            else if (set.source === 'youtube') await this.saveYoutubeList(set);
            else continue;
            await this.save(); this.changed();
          } catch {} // A set that cannot be read shows its length as unknown.
        }
      } while (this.fillAgain);
    })().finally(() => { this.filling = null; });
    return this.filling;
  }
  // Whether this laptop has internet, remembered briefly.
  async isOnline() {
    if (this.onlineCheck && Date.now() - this.onlineCheck.at < 30000) return this.onlineCheck.value;
    const value = await this.tools.online();
    this.onlineCheck = { at: Date.now(), value };
    return value;
  }
  async init() {
    await mkdir(this.youtubeDir, { recursive: true });
    try { this.data = JSON.parse(await readFile(this.file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('Cannot read .data/offline.json. Restore or delete it, then start Booth again.'); }
    this.data.sets ||= {};
    for (const name of await readdir(this.youtubeDir)) if (AUDIO.test(name)) this.files.set(name.slice(0, 11), name);
  }
  // Preparing, checking, background length lookups and on-demand reads all save;
  // writes go one at a time (each with the latest data), so they never interleave.
  save() {
    const write = async () => {
      const temp = `${this.file}.tmp`;
      await writeFile(temp, JSON.stringify(this.data, null, 2)); await rename(temp, this.file);
    };
    this.saving = (this.saving || Promise.resolve()).catch(() => {}).then(write);
    return this.saving;
  }
  changed() { this.emit('status', this.status()); }
  manifest(set) {
    const entry = this.data.sets[set.id];
    return entry?.sourceKey === sourceKey(set) && entry.tracks ? entry : null;
  }
  // The tracks a set can play tonight, and what is left out and why.
  async tracksFor(set) {
    if (set.source === 'soundcheck') return { tracks: [{ name: 'Sound check', duration: 4, url: 'audio/booth-soundcheck.wav' }], unavailable: [] };
    if (set.source === 'file') {
      if (!existsSync(path.join(this.dataDir, 'audio', set.file))) throw issue('The audio file is missing. Attach it again.');
      return { tracks: [{ name: set.filename || 'Audio file', duration: this.duration(set) || 0, url: `audio/${set.file}` }], unavailable: [] };
    }
    let entry = this.manifest(set);
    let tracks = [], unavailable = [];
    if (set.source === 'youtube') {
      // Downloaded audio always plays from this laptop; the rest streams while online.
      const online = !entry || entry.tracks.some(t => t.available && !this.files.has(t.id)) ? await this.isOnline() : false;
      if (!entry) {
        if (!online) throw issue('This YouTube set is not downloaded, and this laptop is offline. Before the festival, use Prepare offline while online.');
        try { await this.saveYoutubeList(set); await this.save(); this.changed(); }
        catch (error) { throw issue(`Its YouTube playlist could not be read (${error.message.replace(/\.$/, '')}).`); }
        entry = this.manifest(set);
      }
      const streamed = [];
      for (const track of entry.tracks) {
        const file = track.available && this.files.get(track.id);
        if (file) tracks.push({ name: track.name, duration: track.duration, url: `offline/youtube/${file}` });
        else if (track.available && online) { tracks.push({ name: track.name, duration: track.duration, url: `stream/youtube/${track.id}` }); streamed.push(track.id); }
        else unavailable.push({ name: track.name, reason: track.available ? 'it was not downloaded' : track.reason });
      }
      this.planStreams(streamed);
    } else if (set.source === 'spotify') {
      if (!entry) {
        // Not prepared yet: while online, read and save the track list now.
        try { await this.prepareSpotify(set); await this.save(); this.changed(); }
        catch (error) { throw issue(`Its track list is not saved yet, and it could not be read now (${error.message.replace(/\.$/, '')}). Open Offline setup and use Prepare offline while online.`); }
        entry = this.manifest(set);
      }
      const missing = new Set(entry.check?.missing || []);
      for (const track of entry.tracks) {
        if (track.available && !missing.has(track.id)) tracks.push({ name: track.name, duration: track.duration, spotifyId: track.id });
        else unavailable.push({ name: track.name, reason: track.available ? 'it is not downloaded in Spotify' : track.reason });
      }
    } else throw issue('Unknown source.');
    if (!tracks.length) throw issue(`Nothing in this set can play offline (${unavailable.length} unavailable). Use Prepare offline, then check again.`);
    return { tracks, unavailable, context: set.source === 'spotify' ? set.url : undefined };
  }
  readiness(set, { ignoreJob = false } = {}) {
    const job = !ignoreJob && this.job?.setId === set.id ? this.job : null;
    const entry = this.manifest(set);
    const unavailable = entry?.tracks?.filter(t => !t.available).map(t => ({ name: t.name, reason: t.reason })) || [];
    const base = { unavailable, duration: this.duration(set), error: this.data.sets[set.id]?.sourceKey === sourceKey(set) ? this.data.sets[set.id].error || null : null };
    if (job) return { ...base, ready: false, label: job.rowLabel || 'PREPARING…' };
    if (set.source === 'pending') return { ...base, ready: false, label: 'NEEDS MUSIC' };
    if (set.source === 'soundcheck') return { ...base, ready: true, label: 'READY OFFLINE' };
    if (set.source === 'file') {
      if (!existsSync(path.join(this.dataDir, 'audio', set.file))) return { ...base, ready: false, label: 'FILE MISSING' };
      return base.error ? { ...base, ready: false, label: 'NEEDS A LOOK' } : { ...base, ready: true, label: 'READY OFFLINE' };
    }
    // Every set plays online; the label says what it still needs for the offline festival.
    if (!entry) return { ...base, ready: false, label: base.error ? 'NEEDS A LOOK' : 'PLAYS ONLINE' };
    const playable = entry.tracks.filter(t => t.available);
    if (!playable.length) return { ...base, ready: false, label: 'NOTHING PLAYABLE' };
    if (set.source === 'youtube') {
      const have = playable.filter(t => this.files.has(t.id)).length;
      return have === playable.length ? { ...base, ready: true, label: `READY OFFLINE · ${plural(have, 'TRACK')}` }
        : { ...base, ready: false, label: have ? `PLAYS ONLINE · ${have} OF ${playable.length} DOWNLOADED` : 'PLAYS ONLINE' };
    }
    if (!entry.check && entry.confirmed) return { ...base, ready: true, saved: true, confirmed: true, label: 'READY OFFLINE · HOST CONFIRMED' };
    if (!entry.check) return { ...base, ready: false, saved: true, label: 'TRACK LIST SAVED · CHECK OFFLINE' };
    const missing = entry.check.missing.length;
    return missing ? { ...base, ready: false, label: `${missing} NOT DOWNLOADED IN SPOTIFY` }
      : { ...base, ready: true, label: `READY OFFLINE · ${plural(playable.length, 'TRACK')}` };
  }
  status() {
    const sets = Object.fromEntries(this.getLineup().sets.map(set => [set.id, this.readiness(set)]));
    return { job: this.job && { kind: this.job.kind, label: this.job.label, setId: this.job.setId }, sets,
      musicAssistant: { ...this.musicAssistant.state } };
  }
  startJob(kind, work) {
    if (this.job) throw busy(this.job.kind === 'check' ? 'The offline check is still running.' : 'Preparing is still running.');
    const controller = new AbortController();
    this.job = { kind, label: kind === 'check' ? 'Starting the offline check…' : 'Starting…', controller };
    this.changed();
    (async () => {
      let summary;
      try { summary = await work(controller.signal); }
      catch (error) { summary = { error: controller.signal.aborted ? null : error.message }; }
      this.job = null; this.changed();
      this.emit('done', { kind, cancelled: controller.signal.aborted, ...summary });
    })();
  }
  progress(change) { Object.assign(this.job, change); this.changed(); }
  cancel() { this.job?.controller.abort(); }

  // ---- Prepare offline (online): save track lists, download YouTube audio ----
  startPrepare() { this.startJob('prepare', signal => this.prepareAll(signal)); }
  async prepareAll(signal) {
    const sets = this.getLineup().sets.filter(set => ['spotify', 'youtube', 'file', 'pending'].includes(set.source));
    const problems = [];
    for (const [i, set] of sets.entries()) {
      if (signal.aborted) break;
      this.progress({ setId: set.id, label: `${set.dj} (${i + 1} of ${sets.length})`, rowLabel: 'PREPARING…' });
      try {
        if (set.source === 'pending') { problems.push(set.dj + ': add music or mark as a pause.'); continue; }
        if (set.source === 'spotify') await this.prepareSpotify(set);
        else if (set.source === 'youtube') await this.prepareYoutube(set, signal);
        else await this.prepareFile(set);
      } catch (error) {
        if (signal.aborted) break;
        problems.push(`${set.dj}: ${error.message}`);
        const previous = this.data.sets[set.id];
        this.data.sets[set.id] = previous?.sourceKey === sourceKey(set) && previous.tracks ? { ...previous, error: error.message } : { sourceKey: sourceKey(set), error: error.message };
      }
      await this.save();
    }
    return { problems };
  }
  async confirmOffline(id, confirmed) {
    if (this.job || typeof confirmed !== 'boolean') throw busy('Wait for offline setup to finish.');
    const set = this.getLineup().sets.find(s => s.id === id && s.source === 'spotify');
    const entry = set && this.manifest(set);
    if (!entry || entry.check || !entry.tracks.some(t => t.available)) throw issue('Check this playlist automatically.');
    const before = entry.confirmed;
    entry.confirmed = confirmed;
    try { await this.save(); } catch (error) { entry.confirmed = before; throw error; }
    this.changed();
  }
  async prepareSpotify(set) {
    let tracks;
    if (this.spotify?.web?.state.connected && !this.musicAssistant.state.connected) {
      tracks = await this.spotify.web.playlistTracks(set);
    } else {
      try { tracks = await this.musicAssistant.playlistTracks(set); }
      catch (error) {
        if (!this.spotify?.web?.state.connected) throw error;
        tracks = await this.spotify.web.playlistTracks(set);
      }
    }
    const previous = this.manifest(set);
    // Keep an earlier offline check only if the track list has not changed since.
    const same = previous && previous.tracks.length === tracks.length && tracks.every((t, i) =>
      previous.tracks[i].id === t.id && previous.tracks[i].available === t.available);
    this.data.sets[set.id] = { sourceKey: sourceKey(set), preparedAt: Date.now(), tracks, ...(same && previous.check && { check: previous.check }), ...(same && previous.confirmed && { confirmed: true }) };
  }
  async listYoutube(set, signal) {
    const source = youtubeSource(set.url);
    if (!source) throw issue('Invalid YouTube link.');
    const url = source.playlist ? `https://www.youtube.com/playlist?list=${source.playlist}` : `https://www.youtube.com/watch?v=${source.video}`;
    let stdout;
    try {
      stdout = await run(this.tools.ytdlp, ['--ignore-config', '--no-cache-dir', '--js-runtimes', `deno:${this.tools.deno}`,
        '--flat-playlist', '--skip-download', '--dump-single-json', '--socket-timeout', '15', '--retries', '2', url], { timeout: 120000, signal });
    } catch { throw issue('The YouTube playlist could not be read. Check that it is public and that this laptop is online.'); }
    const data = JSON.parse(stdout);
    const entries = data.entries || [data];
    if (!entries.length || entries.length > 1000) throw issue('Use a YouTube set with between 1 and 1,000 videos.');
    return entries.map((entry, i) => {
      const name = entry?.title || `YouTube item ${i + 1}`;
      if (!entry || !/^[\w-]{11}$/.test(entry.id) || !entry.duration || entry.is_live || entry.availability === 'private') {
        return { id: entry?.id || null, name, duration: 0, available: false,
          reason: entry?.is_live ? 'live streams cannot be downloaded' : 'private, deleted or without a fixed length' };
      }
      return { id: entry.id, name, duration: Math.round(entry.duration), available: true };
    });
  }
  async saveYoutubeList(set, signal) {
    const tracks = await this.listYoutube(set, signal);
    this.data.sets[set.id] = { sourceKey: sourceKey(set), preparedAt: Date.now(), tracks };
    return tracks;
  }
  async prepareYoutube(set, signal) {
    const tracks = await this.saveYoutubeList(set, signal);
    await this.save();
    const needed = tracks.filter(t => t.available && !this.files.has(t.id));
    const failed = [];
    let done = tracks.filter(t => t.available).length - needed.length;
    const total = done + needed.length;
    const report = () => this.progress({ rowLabel: `DOWNLOADING ${done} OF ${total}` });
    report();
    // A few downloads at a time; long mixes are single large files.
    const queue = [...needed];
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (queue.length && !signal.aborted) {
        const track = queue.shift();
        // Long downloads sometimes drop part-way; one more try usually finishes them.
        try { await this.download(track, signal).catch(error => { if (signal.aborted) throw error; return this.download(track, signal); }); done++; }
        catch (error) { if (!signal.aborted) failed.push(`“${track.name}” (${error.message})`); }
        report();
      }
    }));
    if (failed.length && !signal.aborted) throw issue(`${failed.length} of ${total} videos could not be downloaded: ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? '…' : ''}. Run Prepare offline again to retry them.`);
  }
  async download(track, signal) {
    let stdout;
    try {
      stdout = await run(this.tools.ytdlp, ['--ignore-config', '--no-cache-dir', '--js-runtimes', `deno:${this.tools.deno}`,
        '-f', 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio', '--no-playlist', '--no-mtime', '--no-progress',
        '--socket-timeout', '20', '--retries', '3', '--fragment-retries', '3',
        '-o', path.join(this.youtubeDir, '%(id)s.%(ext)s'), '--no-simulate', '--print', 'after_move:filepath',
        `https://www.youtube.com/watch?v=${track.id}`], { timeout: 45 * 60000, signal });
    } catch (error) {
      const detail = String(error.stderr || '').split('\n').reverse().find(line => line.startsWith('ERROR:'));
      throw issue(detail ? `YouTube said: ${detail.replace(/^ERROR:\s*(\[[^\]]+\]\s*[\w-]+:\s*)?/, '').slice(0, 120)}` : 'YouTube refused or the download failed');
    }
    const name = path.basename(stdout.trim().split('\n').at(-1) || '');
    if (!AUDIO.test(name) || name.slice(0, 11) !== track.id) throw issue('the download did not produce an audio file');
    const file = path.join(this.youtubeDir, name);
    const duration = await this.probe(file);
    if (duration !== null && Math.abs(duration - track.duration) > Math.max(10, track.duration * .03)) {
      await unlink(file).catch(() => {});
      throw issue('the downloaded audio was incomplete');
    }
    this.files.set(track.id, name);
  }
  // Duration in seconds, or null if ffprobe is unavailable.
  async probe(file) {
    try {
      const out = await run(this.tools.ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file], { timeout: 30000 });
      const value = Number(out.trim());
      if (!Number.isFinite(value) || value <= 0) throw issue('the audio file cannot be read');
      return value;
    } catch (error) { if (error.status) throw error; if (error.code === 'ENOENT') return null; throw issue('the audio file cannot be read'); }
  }
  async prepareFile(set) {
    const file = path.join(this.dataDir, 'audio', set.file);
    if (!existsSync(file)) throw issue('The audio file is missing. Attach it again.');
    const duration = await this.probe(file);
    this.data.sets[set.id] = { sourceKey: sourceKey(set), preparedAt: Date.now(), duration: duration ? Math.round(duration) : 0 };
  }

  // ---- Check offline (Wi-Fi off): prove every set plays without internet ----
  async startCheck() {
    if (this.job) throw busy('Preparing is still running. Wait for it, or cancel it.');
    if (this.isPlaying()) throw busy('Stop playback first: the check briefly plays each Spotify track (silently).');
    if (await this.tools.online()) throw busy('Turn off Wi-Fi first. This check proves the sets play with no internet, so it only means something offline.');
    // The host may have started playback while the network probe was running.
    if (this.isPlaying()) throw busy('Stop playback before checking offline.');
    this.startJob('check', signal => this.checkAll(signal));
  }
  async checkAll(signal) {
    const problems = [];
    const sets = this.getLineup().sets;
    const spotifySets = sets.filter(set => set.source === 'spotify' && this.manifest(set));
    let volume;
    if (spotifySets.length) {
      volume = await this.spotify.volume();
      if (!Number.isFinite(volume)) throw issue('Cannot read the Spotify volume. Check the app and try again.');
    }
    try {
      if (spotifySets.length) await this.spotify.setup(0);
      for (const [i, set] of sets.entries()) {
        if (signal.aborted) break;
        this.progress({ setId: set.id, label: `${set.dj} (${i + 1} of ${sets.length})`, rowLabel: 'CHECKING…' });
        if (set.source === 'pending') { problems.push(set.dj + ': add music or mark as a pause.'); continue; }
        if (set.source === 'spotify') {
          const entry = this.manifest(set);
          if (!entry) { problems.push(`${set.dj}: the track list is not saved; prepare it while online.`); continue; }
          const missing = await this.checkSpotify(set, entry, signal);
          if (signal.aborted) break;
          const checked = { ...entry, check: { at: Date.now(), missing } };
          delete checked.confirmed;
          this.data.sets[set.id] = checked;
          if (missing.length) problems.push(`${set.dj}: ${missing.length} track${missing.length === 1 ? '' : 's'} not downloaded in Spotify`);
          try { await this.save(); }
          catch (error) { this.data.sets[set.id] = entry; throw error; }
        } else if (set.source === 'youtube' || set.source === 'file') {
          try { await this.tracksFor(set); } catch (error) { problems.push(`${set.dj}: ${error.message}`); continue; }
          const ready = this.readiness(set, { ignoreJob: true });
          if (!ready.ready) problems.push(`${set.dj}: ${ready.label.toLowerCase()}`);
        }
      }
    } finally {
      if (spotifySets.length) { await this.spotify.pause().catch(() => {}); if (Number.isFinite(volume)) await this.spotify.setVolume(volume).catch(() => {}); }
    }
    return { problems };
  }
  // Plays each track briefly at volume 0. Offline, Spotify skips or refuses
  // anything that is not downloaded.
  async checkSpotify(set, entry, signal) {
    const ids = new Set(entry.tracks.map(t => t.id));
    const playable = entry.tracks.filter(t => t.available);
    const missing = [];
    for (const [i, track] of playable.entries()) {
      if (signal.aborted) return missing;
      this.progress({ rowLabel: `CHECKING ${i + 1} OF ${playable.length}` });
      if (!await this.spotifyPlays(track.id, set.url, ids)) missing.push(track.id);
    }
    return missing;
  }
  async spotifyPlays(id, context, ids) {
    const before = (await this.spotify.status().catch(() => null))?.id;
    try { await this.spotify.play(id, context, 0, { localOnly: true }); } catch (error) { if (/not allowed/i.test(error.message)) throw error; return false; }
    const started = Date.now();
    let first = null, observedId;
    while (Date.now() - started < 6000) {
      await wait(250);
      const status = await this.spotify.status().catch(() => null);
      if (!status || status.state !== 'playing') continue;
      if (status.id !== id) {
        // Another track from the playlist means Spotify skipped this one.
        if (ids.has(status.id)) { if (Date.now() - started > 1500) return false; continue; }
        // Anything else only counts as Spotify's other release of the requested song:
        // a fresh start, not whatever was already playing. Otherwise keep waiting (and fail).
        if (status.id === before || status.position >= 5) continue;
      }
      if (observedId !== status.id || status.position < first) {
        first = status.position;
        observedId = status.id;
      }
      if (status.position > first + .3) return true;
    }
    return false;
  }
  async openInSpotify(setId) {
    const set = this.getLineup().sets.find(s => s.id === setId && s.source === 'spotify');
    if (!set) throw issue('That Spotify set is no longer in the lineup.');
    await this.spotify.open(set.url);
  }
  // ---- Online: stream YouTube audio that is not downloaded ----
  // The signed audio address and its request headers stay on this laptop; the
  // page only sees /stream/youtube/<id>. Byte ranges pass through, so seeking works.
  resolveStream(id) {
    const cached = this.streams.get(id);
    if (cached instanceof Promise) return cached;
    if (cached && cached.expires > Date.now() + 10 * 60000) return Promise.resolve(cached);
    const pending = (async () => {
      let stdout;
      try {
        stdout = await run(this.tools.ytdlp, ['--ignore-config', '--no-cache-dir', '--js-runtimes', `deno:${this.tools.deno}`,
          '-f', 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio', '--no-playlist', '--skip-download', '--dump-single-json',
          '--socket-timeout', '15', '--retries', '1', `https://www.youtube.com/watch?v=${id}`], { timeout: 90000 });
      } catch { throw issue('YouTube did not provide this audio'); }
      const media = JSON.parse(stdout);
      if (!media.url) throw issue('YouTube did not provide this audio');
      const expires = Number(new URL(media.url).searchParams.get('expire')) * 1000 || Date.now() + 30 * 60000;
      const entry = { url: media.url, headers: media.http_headers || {}, type: media.ext === 'webm' ? 'audio/webm' : 'audio/mp4', expires };
      // YouTube refuses a fresh address for a few seconds (yt-dlp waits too).
      const availableAt = Number(media.available_at || 0) * 1000;
      if (availableAt > Date.now()) await wait(Math.min(availableAt - Date.now() + 250, 30000));
      this.streams.set(id, entry);
      return entry;
    })();
    this.streams.set(id, pending);
    pending.catch(() => { if (this.streams.get(id) === pending) this.streams.delete(id); });
    return pending;
  }
  // Look up the next streamed tracks ahead of time, so tracks follow each other without a long gap.
  planStreams(ids) {
    ids.forEach((id, i) => this.upNext.set(id, ids.slice(i + 1, i + 3)));
    this.warmStreams(ids.slice(0, 2));
  }
  warmStreams(ids) { for (const id of ids) this.resolveStream(id).catch(() => {}); }
  async stream(req, res, id) {
    this.warmStreams(this.upNext.get(id) || []);
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    for (let attempt = 0; ; attempt++) {
      const source = await this.resolveStream(id);
      let upstream;
      try {
        upstream = await fetch(source.url, { method: req.method, signal: controller.signal,
          headers: { ...source.headers, ...(req.headers.range && { Range: req.headers.range }) } });
      } catch { throw issue('The YouTube stream could not be reached.'); }
      // An expired address: look it up again, once.
      if ([401, 403].includes(upstream.status) && !attempt) { this.streams.delete(id); continue; }
      if (!upstream.ok) throw issue('YouTube refused this audio stream.');
      const headers = { 'Content-Type': source.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
      for (const [name, header] of [['Content-Length', 'content-length'], ['Content-Range', 'content-range']]) {
        if (upstream.headers.get(header)) headers[name] = upstream.headers.get(header);
      }
      res.writeHead(upstream.status, headers);
      if (req.method === 'HEAD' || !upstream.body) return res.end();
      await pipeline(Readable.fromWeb(upstream.body), res).catch(() => {});
      return;
    }
  }
  async youtubeFile(name) {
    if (!AUDIO.test(name)) return null;
    const file = path.join(this.youtubeDir, name);
    return (await stat(file).catch(() => null))?.isFile() ? file : null;
  }
}
