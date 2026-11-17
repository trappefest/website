import { EventEmitter } from 'node:events';
import { readFile, writeFile, rename, chmod } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { youtubeSource } from './core.mjs';

const execute = promisify(execFile);
const issue = message => Object.assign(new Error(message), { status: 502 });
const loadCancelled = () => Object.assign(new Error('Loading was cancelled.'), { status: 409, cancelled: true });
// A problem with one track (as opposed to the whole set or the queue itself).
// It is retried once, then skipped; see recoverTrack.
const trackIssue = (reason, index) => Object.assign(new Error(reason), { status: 502, track: true, reason, index });
const reasonOf = error => error.reason || 'could not be started';
const MAX_FAILED_IN_A_ROW = 3;
const SILENCE_LIMIT = 3 * 60000;
export const sourceKey = set => JSON.stringify([set.source, set.url, set.file, set.finalTrack]);

// DJ boundaries belong to Booth. Each MA queue is an exact, finite set of tracks;
// the service advances the DJ only after MA explicitly reports that queue ended.
export class MusicAssistantEngine extends EventEmitter {
  constructor({ dataDir, root, getLineup, hasController, baseUrl = 'http://127.0.0.1:8095', rpc, resolver }) {
    super();
    this.dataDir = dataDir; this.root = root; this.getLineup = getLineup; this.hasController = hasController;
    this.baseUrl = baseUrl; this.rpcOverride = rpc; this.resolverOverride = resolver;
    this.cache = new Map(); this.pendingAuth = new Map();
    this.lock = Promise.resolve(); this.locked = false; this.waiting = 0; this.load = null; this.commandsInFlight = 0;
    this.warming = new Map();
    this.state = { connected: false, configured: false, phase: 'idle', setId: null, playerId: null, loadingSetId: null, skipped: [],
      position: 0, duration: 0, trackIndex: 0, trackCount: 0, trackName: '', autoAdvance: true, error: null, completed: [] };
  }
  snapshot() { return { ...this.state, checkedAt: Date.now() }; }
  update(value) { Object.assign(this.state, value); this.emit('state', this.snapshot()); }
  async init() {
    try { this.accessToken = JSON.parse(await readFile(path.join(this.dataDir, 'music-assistant.json'), 'utf8')).accessToken; }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (this.accessToken) {
      this.update({ configured: true });
      try { await this.rpc('auth/me'); this.update({ connected: true }); } catch { this.update({ error: 'Reconnect Music Assistant in Playback setup.' }); }
    }
    this.timer = setInterval(() => this.poll(), 600);
    this.timer.unref();
  }
  async rpc(command, args = {}, credential = this.accessToken) {
    if (this.rpcOverride) return this.rpcOverride(command, args);
    if (!credential) throw issue('Connect Music Assistant in Playback setup first.');
    let response;
    try {
      response = await fetch(`${this.baseUrl}/api`, { method: 'POST', signal: AbortSignal.timeout(90000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
        body: JSON.stringify({ message_id: randomBytes(8).toString('hex'), command, args }) });
    } catch { throw issue('Music Assistant is unreachable. Check that its local service is running.'); }
    if (response.status === 401 || response.status === 403) throw issue('Music Assistant needs a new connection. Open Playback setup.');
    if (!response.ok) throw issue(`Music Assistant could not complete ${command.split('/').at(-1)}. Check the source and retry.`);
    return response.json();
  }
  beginConnection(origin) {
    const state = randomBytes(32).toString('hex');
    this.pendingAuth.clear(); this.pendingAuth.set(state, Date.now() + 600000);
    const callback = `${origin}/booth/api/engine/callback?state=${state}`;
    return `${this.baseUrl}/login?return_url=${encodeURIComponent(callback)}&device_name=The%20Booth`;
  }
  async finishConnection(state, code) {
    const expiry = this.pendingAuth.get(state); this.pendingAuth.delete(state);
    if (!expiry || expiry < Date.now() || typeof code !== 'string' || code.length < 16 || code.length > 8192) throw issue('Connection expired. Try Connect Music Assistant again.');
    await this.rpc('auth/me', {}, code);
    const file = path.join(this.dataDir, 'music-assistant.json');
    await writeFile(`${file}.tmp`, JSON.stringify({ accessToken: code }), { mode: 0o600 });
    await chmod(`${file}.tmp`, 0o600); await rename(`${file}.tmp`, file);
    this.accessToken = code;
    this.update({ configured: true, connected: true, error: null });
  }
  async youtubeMetadata(set) {
    if (this.resolverOverride) return this.resolverOverride(set);
    const source = youtubeSource(set.url);
    if (!source) throw issue('Invalid YouTube source.');
    const url = source.playlist ? `https://www.youtube.com/playlist?list=${source.playlist}` : `https://www.youtube.com/watch?v=${source.video}`;
    const binary = path.resolve(this.root, './music-assistant-trial/.runtime/youtube-probe/bin/yt-dlp');
    let result;
    try {
      result = await execute(binary, ['--ignore-config', '--no-cache-dir', '--js-runtimes', 'deno:/opt/homebrew/bin/deno',
        '--flat-playlist', '--skip-download', '--dump-single-json', '--socket-timeout', '15', '--retries', '1', url],
      { timeout: 120000, maxBuffer: 12 * 1024 * 1024 });
    } catch { throw issue('YouTube playlist could not be read. Check that it is public, then retry.'); }
    const data = JSON.parse(result.stdout);
    const entries = data.entries || [data];
    if (!entries.length || entries.length > 1000) throw issue('Use a YouTube set with between 1 and 1,000 videos.');
    return entries.map((entry, i) => {
      if (!entry || !/^[\w-]{11}$/.test(entry.id) || !entry.duration || entry.is_live || entry.availability === 'private') {
        return { name: entry?.title || `YouTube item ${i + 1}`, available: false,
          reason: entry?.is_live ? 'live streams cannot play' : 'private, deleted or without a fixed length' };
      }
      const itemId = `http://host.lima.internal:4323/youtube/${entry.id}.m4a`;
      return { media_type: 'track', provider: 'builtin', item_id: itemId, uri: `builtin://track/${itemId}`,
        name: entry.title || `YouTube item ${i + 1}`, duration: Math.round(entry.duration), artists: [],
        provider_mappings: [{ item_id: itemId, provider_domain: 'builtin', provider_instance: 'builtin', available: true,
          audio_format: { content_type: 'm4a', sample_rate: 44100, bit_depth: 16 } }] };
    });
  }
  async resolveSet(set, refresh = false) { return (await this.resolveSource(set, refresh)).tracks; }
  // Tracks already known to be unavailable are left out (and reported), rather
  // than refusing the whole set. A set with nothing playable is still a failure.
  async resolveSource(set, refresh = false) {
    const key = sourceKey(set);
    const cached = this.cache.get(key);
    if (!refresh && cached && Date.now() - cached.time < 30 * 60000) return cached;
    let tracks;
    if (set.source === 'spotify') {
      const id = set.url.split(':').at(-1);
      const playlist = await this.rpc('music/item_by_uri', { uri: `spotify://playlist/${id}` });
      tracks = await this.rpc('music/playlists/playlist_tracks', { item_id: playlist.item_id, provider_instance_id_or_domain: playlist.provider, force_refresh: refresh });
      if (set.finalTrack) {
        const final = tracks.findIndex(t => t.item_id === set.finalTrack.split(':').at(-1));
        if (final < 0) throw issue('The marked final Spotify track is not in this playlist. Edit the set.');
        tracks = tracks.slice(0, final + 1);
      }
    } else if (set.source === 'youtube') tracks = await this.youtubeMetadata(set);
    else {
      const file = set.source === 'soundcheck' ? 'booth-soundcheck.wav' : set.file;
      tracks = [await this.rpc('music/item', { media_type: 'track', provider_instance_id_or_domain: 'builtin', item_id: `http://host.lima.internal:4323/files/${file}` })];
    }
    if (!tracks?.length) throw issue(`${set.dj}’s playlist is empty. Fix it before starting.`);
    const playable = tracks.filter(t => t.available !== false && t.duration);
    const unavailable = tracks.filter(t => !playable.includes(t)).map(t => ({ name: t.name || 'Unknown track', reason: t.reason || 'unavailable' }));
    if (!playable.length) throw issue(`Nothing in ${set.dj}’s playlist can be played (${unavailable.length} unavailable). Fix it before starting.`);
    const resolved = { time: Date.now(), tracks: playable, unavailable };
    this.cache.set(key, resolved);
    return resolved;
  }
  async prepare() {
    const results = [];
    for (const set of this.getLineup().sets) {
      try {
        const { tracks, unavailable } = await this.resolveSource(set, true);
        results.push({ setId: set.id, sourceKey: sourceKey(set), count: tracks.length, unavailable });
      } catch (error) { results.push({ setId: set.id, sourceKey: sourceKey(set), error: error.message }); }
    }
    this.update({ preparation: results }); return results;
  }
  async warmTrack(track) {
    const match = /^http:\/\/host\.lima\.internal:4323(\/youtube\/[\w-]{11}\.m4a)$/.exec(track?.item_id || '');
    if (!match || this.rpcOverride) return;
    const key = match[1];
    if (this.warming.has(key)) return this.warming.get(key);
    const pending = (async () => {
      try {
        const response = await fetch(`http://127.0.0.1:4323${key}`, { method: 'HEAD', signal: AbortSignal.timeout(110000) });
        if (!response.ok) throw issue(`YouTube could not prepare “${track.name}”. Retry or choose another set.`);
      } catch (error) {
        throw Object.assign(issue(error.status ? error.message : `YouTube could not prepare “${track.name}”. Check its availability and retry.`),
          { reason: 'YouTube could not prepare the audio' });
      }
      finally { this.warming.delete(key); }
    })();
    this.warming.set(key, pending); return pending;
  }
  async warmWithRetry(track) {
    try { await this.warmTrack(track); } catch { await this.warmTrack(track); }
  }
  async warmTracks(tracks) { await Promise.all(tracks.map(track => this.warmTrack(track))); }
  // Playback changes run one at a time, in arrival order. Callers wait for the
  // short status poll instead of being rejected because it happened to be running.
  async exclusive(work) {
    const previous = this.lock; let release;
    this.lock = new Promise(resolve => { release = resolve; });
    this.waiting++;
    try { await previous; } finally { this.waiting--; }
    this.locked = true;
    try { return await work(); } finally { this.locked = false; release(); }
  }
  // Loading a DJ set can take minutes (playlist reads, YouTube resolution). Only
  // choosing a DJ or Cancel interrupts it; other controls say why they must wait.
  assertNotLoading() {
    if (!this.load) return;
    const dj = this.getLineup().sets.find(s => s.id === this.state.loadingSetId)?.dj || 'the next DJ';
    throw Object.assign(new Error(`Still getting ${dj} ready. Cancel loading first, or wait.`), { status: 409 });
  }
  async start(setId, playerId, autoAdvance = this.state.autoAdvance) {
    this.load?.abort();
    return this.exclusive(() => this.startInternal(setId, playerId, autoAdvance));
  }
  async cancelLoad() {
    if (!this.load) return;
    this.load.abort();
    await this.exclusive(async () => {});
  }
  // Race slow, non-destructive work against cancellation.
  async step(work, signal) {
    if (signal.aborted) throw loadCancelled();
    let onAbort;
    const aborted = new Promise((_, reject) => { onAbort = () => reject(loadCancelled()); signal.addEventListener('abort', onAbort, { once: true }); });
    try { return await Promise.race([work, aborted]); } finally { signal.removeEventListener('abort', onAbort); }
  }
  async resolvePlayer(clientId, signal) {
    const deadline = Date.now() + 25000;
    do {
      const players = await this.step(this.rpc('players/all'), signal);
      const player = players.find(p => p.available && p.player_id === clientId && p.type !== 'protocol')
        || players.find(p => p.available && p.output_protocols?.some(output => output.output_protocol_id === clientId && output.available));
      if (player) return player.player_id;
      await this.step(new Promise(resolve => setTimeout(resolve, 300)), signal);
    } while (Date.now() < deadline);
    throw issue('Booth audio did not register. Click Play to reconnect.');
  }
  async startInternal(setId, playerId, autoAdvance) {
    const set = this.getLineup().sets.find(s => s.id === setId);
    if (!set) throw issue('This DJ is no longer in the lineup.');
    if (typeof playerId !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(playerId)) throw issue('Enable audio on this Booth page first.');
    const clientId = playerId;
    const load = new AbortController(); const { signal } = load;
    const before = { phase: this.state.phase, error: this.state.error };
    let replacing = false;
    this.load = load;
    this.update({ phase: 'loading', loadingSetId: setId, error: null });
    const checkpoint = () => { if (signal.aborted) throw loadCancelled(); };
    try {
      // Resolve before stopping, so a bad next set never destroys the current queue.
      const source = await this.step(this.resolveSource(set), signal);
      let tracks = source.tracks; const openingSkips = [];
      // The opening track gets the same retry-then-skip treatment as any other.
      for (;;) {
        try { await this.step(this.warmWithRetry(tracks[0]), signal); break; }
        catch (error) {
          if (error.cancelled) throw error;
          openingSkips.push({ name: tracks[0].name, reason: reasonOf(error) });
          if (openingSkips.length >= MAX_FAILED_IN_A_ROW || tracks.length === 1) {
            throw issue(`${openingSkips.length === 1 ? 'The first track' : `${openingSkips.length} tracks in a row`} could not be prepared (last: “${tracks[0].name}”, ${reasonOf(error)}). Needs a look: check the source, then retry or choose another DJ.`);
          }
          tracks = tracks.slice(1);
        }
      }
      this.warmTracks(tracks.slice(1, 3)).catch(() => {});
      playerId = await this.resolvePlayer(playerId, signal);
      const player = await this.step(this.rpc('players/get', { player_id: playerId }), signal);
      if (!player?.available) throw issue('Booth audio is disconnected. Click Play to reconnect.');
      // From here the old queue is replaced. Queue RPCs are not raced: a late
      // play_media must never land after a cancelled load has stopped the queue.
      checkpoint(); replacing = true;
      await this.rpc('player_queues/stop', { queue_id: playerId });
      await this.rpc('player_queues/clear', { queue_id: playerId });
      await this.rpc('player_queues/autoplay', { queue_id: playerId, autoplay_enabled: false });
      await this.rpc('player_queues/repeat', { queue_id: playerId, repeat_mode: 'off' });
      checkpoint();
      await this.rpc('player_queues/play_media', { queue_id: playerId, media: tracks, option: 'replace', shuffle: false });
      checkpoint();
      const items = await this.rpc('player_queues/items', { queue_id: playerId, limit: 1001 });
      if (items.length !== tracks.length) throw issue('Music Assistant did not load the complete set. Playback stopped.');
      const queue = await this.rpc('player_queues/get', { queue_id: playerId });
      if (queue?.current_index !== 0) throw issue('The first track could not be started. Playback stopped instead of skipping it.');
      checkpoint();
      this.queueItems = items.map(i => i.queue_item_id);
      this.activeTracks = tracks;
      this.update({ setId, playerId, clientId, failedSetId: null, loadingSetId: null, phase: 'loading', autoAdvance, trackCount: tracks.length, trackIndex: 0,
        trackName: tracks[0].name, duration: tracks[0].duration, position: 0,
        completed: this.state.completed.filter(id => id !== setId) });
      this.startedAt = Date.now(); this.lastAudioAt = Date.now();
      this.seenIndex = null; this.retry = null; this.playedCount = 0; this.failedInARow = openingSkips.length;
      for (const skip of [...source.unavailable, ...openingSkips]) this.recordSkip(set, skip.name, skip.reason);
      // Warm the next source's metadata without changing the playing queue.
      const sets = this.getLineup().sets; const next = sets[sets.findIndex(s => s.id === setId) + 1];
      if (next) this.resolveSet(next).then(tracks => this.warmTracks(tracks.slice(0, 3))).catch(() => {});
    } catch (error) {
      if (signal.aborted) {
        if (replacing) {
          // The previous queue is gone: stay stopped on the cancelled DJ. Play restarts it.
          await this.rpc('player_queues/stop', { queue_id: playerId }).catch(() => {});
          this.queueItems = null; this.activeTracks = null;
          this.update({ setId, playerId, clientId, loadingSetId: null, phase: 'stopped', error: null,
            trackCount: 0, trackIndex: 0, trackName: '', duration: 0, position: 0 });
        } else this.update({ ...before, loadingSetId: null }); // The previous set never stopped playing.
        throw loadCancelled();
      }
      this.update({ failedSetId: setId, loadingSetId: null });
      await this.fail(`${set.dj}: ${error.message}`, playerId); throw error;
    } finally { if (this.load === load) this.load = null; }
  }
  async fail(message, playerId = this.state.playerId) {
    this.update({ phase: 'error', error: message });
    if (playerId) await this.rpc('player_queues/stop', { queue_id: playerId }).catch(() => {});
  }
  async outputLost() {
    if (this.state.setId && ['playing', 'loading'].includes(this.state.phase)) await this.fail('Booth audio disconnected. Click Play to reconnect and resume.');
  }
  async command(command, value) {
    if (command === 'auto') { this.update({ autoAdvance: Boolean(value) }); return; }
    if (command === 'cancel') return this.cancelLoad();
    this.assertNotLoading();
    // Two quick clicks must not skip two DJs; only the background poll is waited for.
    if (this.commandsInFlight) throw Object.assign(new Error('Wait for the current playback change to finish.'), { status: 409 });
    this.commandsInFlight = 1;
    try { return await this.exclusive(() => this.runCommand(command, value)); }
    finally { this.commandsInFlight = 0; }
  }
  async runCommand(command, value) {
    const queue_id = this.state.playerId;
    if (!queue_id || !this.state.setId) throw issue('Start a DJ set first.');
    if (command === 'resume' && this.state.phase === 'stopped') return this.startInternal(this.state.setId, this.state.clientId, this.state.autoAdvance);
    if (command === 'set-next' || command === 'set-previous') return this.changeSet(command === 'set-next' ? 1 : -1);
    if (command === 'stop') { await this.rpc('player_queues/stop', { queue_id }); this.update({ phase: 'paused' }); return; }
    if (command === 'seek') {
      if (!Number.isFinite(value) || value < 0 || value > this.state.duration) throw issue('Invalid playback position.');
      if (value >= this.state.duration - .25) return this.nextTrack();
      this.update({ phase: 'loading' }); this.startedAt = Date.now();
      await this.rpc('player_queues/seek', { queue_id, position: Math.floor(value) });
    } else if (command === 'next') return this.nextTrack();
    else if (command === 'previous') {
      const index = this.state.position > 5 ? this.state.trackIndex : Math.max(0, this.state.trackIndex - 1);
      await this.warmTrack(this.activeTracks[index]);
      this.warmTracks(this.activeTracks.slice(index + 1, index + 3)).catch(() => {});
      await this.rpc('player_queues/play_index', { queue_id, index });
      this.update({ trackIndex: index, position: 0, phase: 'loading' }); this.startedAt = Date.now(); this.seenIndex = null; this.retry = null;
    }
    else if (command === 'pause' || command === 'resume') {
      if (command === 'resume' && this.state.phase === 'finished') return this.startInternal(this.state.setId, this.state.clientId, this.state.autoAdvance);
      await this.rpc(`player_queues/${command}`, { queue_id });
      if (command === 'pause') this.update({ phase: 'paused' });
    } else throw issue('Unknown playback command.');
    await this.check();
  }
  async nextTrack() {
    if (this.state.trackIndex + 1 >= this.state.trackCount) return this.completeSet();
    await this.warmTrack(this.activeTracks[this.state.trackIndex + 1]);
    this.warmTracks(this.activeTracks.slice(this.state.trackIndex + 2, this.state.trackIndex + 4)).catch(() => {});
    await this.rpc('player_queues/play_index', { queue_id: this.state.playerId, index: this.state.trackIndex + 1 });
    this.update({ trackIndex: this.state.trackIndex + 1, position: 0, phase: 'loading' }); this.startedAt = Date.now(); this.retry = null;
    await this.check();
  }
  async changeSet(direction) {
    const sets = this.getLineup().sets; const next = sets[sets.findIndex(s => s.id === this.state.setId) + direction];
    if (next) return this.startInternal(next.id, this.state.clientId, this.state.autoAdvance);
    if (direction > 0) { await this.rpc('player_queues/stop', { queue_id: this.state.playerId }); this.update({ phase: 'finished', position: this.state.duration }); }
  }
  async completeSet() {
    await this.rpc('player_queues/stop', { queue_id: this.state.playerId });
    this.update({ phase: 'finished', position: this.state.duration, completed: [...new Set([...this.state.completed, this.state.setId])] });
    if (this.state.autoAdvance) await this.changeSet(1);
  }
  async refresh() {
    const queue = await this.rpc('player_queues/get', { queue_id: this.state.playerId });
    if (!queue) throw issue('Booth audio player is unavailable. Reconnect using Play.');
    if (queue.autoplay_enabled || queue.shuffle_enabled || queue.repeat_mode !== 'off') throw issue('Queue settings changed outside Booth. Playback stopped; restart this DJ set.');
    if (queue.current_item && !this.queueItems?.includes(queue.current_item.queue_item_id)) throw issue('The queue changed outside Booth. Restart this DJ set.');
    const items = await this.rpc('player_queues/items', { queue_id: this.state.playerId, limit: 1001 });
    if (items.length !== this.queueItems.length || items.some((item, i) => item.queue_item_id !== this.queueItems[i])) throw issue('The queue changed outside Booth. Restart this DJ set.');
    const index = queue.current_index ?? 0;
    const naturalNext = index === this.state.trackIndex + 1 && this.state.position >= this.state.duration - 2;
    if (index !== this.state.trackIndex && !naturalNext) {
      // Music Assistant moves past tracks it could not play. That is a skip we
      // record and count; any other jump means something else is driving the queue.
      const passed = items.slice(this.state.trackIndex, index);
      if (index < this.state.trackIndex || !passed.every(item => item.available === false)) throw issue('Music Assistant skipped tracks unexpectedly. Playback stopped.');
      for (const item of passed) this.countSkip(this.activeTracks[items.indexOf(item)]?.name || item.name, 'Music Assistant could not play it');
    }
    const changed = index !== this.state.trackIndex;
    if (changed) { this.startedAt = Date.now(); this.idleSince = null; this.warmTracks(this.activeTracks.slice(index + 1, index + 4)).catch(() => {}); }
    const playing = queue.state === 'playing' && (queue.elapsed_time || 0) > 0;
    if (playing) {
      if (this.seenIndex !== index) { this.seenIndex = index; this.playedCount++; this.failedInARow = 0; }
      this.lastAudioAt = Date.now();
      // A retried track that has played for a while is healthy again.
      if (this.retry?.index === index && Date.now() - this.retry.at > 30000) this.retry = null;
    }
    // A stale "unavailable" flag on a track that is audibly playing is not a failure.
    if (queue.current_item?.available === false && !playing) throw trackIssue('Music Assistant marked it unavailable', index);
    const reachedEnd = (queue.elapsed_time || 0) >= (queue.current_item?.duration || this.state.duration) - 2;
    if (queue.ended && this.seenIndex !== index && !reachedEnd) throw trackIssue('it ended without playing', index);
    this.update({ connected: true, trackIndex: index, trackName: queue.current_item?.name || this.state.trackName,
      duration: queue.current_item?.duration || this.state.duration,
      position: Math.min(queue.current_item?.duration || this.state.duration, queue.corrected_elapsed_time ?? queue.elapsed_time ?? 0),
      phase: queue.ended ? 'finished' : queue.state === 'playing' ? 'playing' : queue.state === 'paused' ? 'paused' : this.state.phase === 'loading' || changed ? 'loading' : this.state.phase });
    if (queue.ended) return true;
    // Sendspin may report idle before the final queue-ended update, and briefly
    // while rebuilding a seek stream. Neither is proof of a failed DJ boundary.
    if (queue.state === 'idle' && !queue.ended && this.state.phase !== 'paused') {
      this.idleSince ||= Date.now();
      if (Date.now() - this.idleSince > 10000 && Date.now() - this.startedAt > 10000) throw trackIssue('the audio stopped', index);
    } else this.idleSince = null;
    if (this.state.phase === 'loading' && Date.now() - this.startedAt > 60000) throw trackIssue('it did not start within a minute', index);
    return false;
  }
  // refresh(), plus the track policy: a failing track is retried once from about
  // where it stopped, then skipped. Whole-set failures still stop for a person.
  async check() {
    try { return await this.refresh(); }
    catch (error) {
      if (!error.track) throw error;
      try { await this.recoverTrack(error); }
      catch (failure) { if (!failure.cancelled && this.state.phase !== 'error') await this.fail(failure.message); throw failure; }
      return false;
    }
  }
  currentSet() { return this.getLineup().sets.find(s => s.id === this.state.setId); }
  recordSkip(set, track, reason) {
    const entry = { setId: set?.id || this.state.setId, dj: set?.dj || '', track, reason, at: Date.now() };
    this.update({ skipped: [...this.state.skipped, entry].slice(-50) });
  }
  countSkip(track, reason) {
    const dj = this.currentSet()?.dj || 'This DJ';
    this.recordSkip(this.currentSet(), track, reason);
    this.failedInARow++;
    if (this.failedInARow >= MAX_FAILED_IN_A_ROW) {
      throw issue(`${dj}: ${this.failedInARow} tracks in a row failed (last: “${track}”, ${reason}). Needs a look: check the source, then retry this DJ or choose another.`);
    }
  }
  async startTrack(index, resumeAt = 0) {
    const queue_id = this.state.playerId, track = this.activeTracks[index];
    await this.rpc('player_queues/play_index', { queue_id, index });
    if (resumeAt) await this.rpc('player_queues/seek', { queue_id, position: resumeAt });
    this.update({ trackIndex: index, trackName: track.name, duration: track.duration, position: resumeAt, phase: 'loading' });
    this.startedAt = Date.now(); this.idleSince = null; this.seenIndex = null;
  }
  async recoverTrack(error) {
    const dj = this.currentSet()?.dj || 'This DJ';
    let index = error.index ?? this.state.trackIndex, reason = error.reason;
    if (Date.now() - this.lastAudioAt > SILENCE_LIMIT) {
      throw issue(`${dj}: no audio for over three minutes (last problem: “${this.activeTracks[index]?.name}”, ${reason}). Needs a look: check the source, then retry this DJ or choose another.`);
    }
    if (this.retry?.index !== index) {
      this.retry = { index, at: Date.now() };
      const resumeAt = index === this.state.trackIndex && this.state.position > 5 ? Math.floor(this.state.position - 3) : 0;
      try { await this.warmTrack(this.activeTracks[index]); await this.startTrack(index, resumeAt); return; }
      catch (retryError) { reason = reasonOf(retryError); }
    }
    // Still failing: skip forward until a track starts, the set runs out, or the limit is reached.
    for (;;) {
      this.countSkip(this.activeTracks[index].name, reason);
      index++;
      if (index >= this.state.trackCount) {
        if (!this.playedCount) throw issue(`${dj}: nothing in this set could be played. Needs a look: check the source, then retry this DJ or choose another.`);
        return this.completeSet();
      }
      try {
        await this.warmWithRetry(this.activeTracks[index]);
        await this.startTrack(index); this.retry = null;
        this.warmTracks(this.activeTracks.slice(index + 1, index + 3)).catch(() => {});
        return;
      } catch (skipError) { reason = reasonOf(skipError); }
    }
  }
  // The poll is opportunistic: it yields to any running or queued command.
  async poll() {
    if (this.locked || this.waiting || !this.state.setId || ['finished', 'error', 'stopped'].includes(this.state.phase)) return;
    return this.exclusive(async () => {
      try {
        if (!this.hasController()) throw issue('The controlling Booth page disconnected. Click Play to resume.');
        if (!this.getLineup().sets.some(s => s.id === this.state.setId)) throw issue('The active DJ was removed. Choose another set.');
        if (await this.check()) await this.completeSet();
      } catch (error) { if (!error.cancelled && this.state.phase !== 'error') await this.fail(error.message); } // Keep the more specific message.
    });
  }
  close() { clearInterval(this.timer); }
}
