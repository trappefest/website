import { EventEmitter } from 'node:events';

// A deck plays one DJ set and reports a normalised status to the engine:
// { index, position, duration, name?, state: playing|paused|loading|idle|ended|error,
//   error?, passed?: [indexes it moved past without playing], lost?, outside? }
// `lost` and `outside` are set-level problems; `error` is a problem with one track.

const END_MARGIN = 0.25; // seconds before the end of a set's last track when Booth pauses Spotify

// The Spotify app advances through the playlist itself (keeping its own
// transitions). Booth watches which track is playing and stops the set exactly
// at the end of its last track, so Spotify's Autoplay and anything after a
// marked final track never play.
export class SpotifyDeck {
  constructor(app) { this.app = app; }
  async begin({ tracks, context, shuffle = false, volume, index = 0, position = 0 }) {
    this.shuffle = shuffle;
    this.tracks = tracks; this.context = context; this.aliases = new Map(); this.loaded = false;
    if (shuffle) await this.app.setup(volume, true);
    else await this.app.setup(volume);
    await this.startTrack(index, position);
  }
  // A playlist can hold the same track more than once: use the copy nearest to
  // where the set is, looking forward first.
  indexOf(id) {
    if (this.aliases.has(id)) return this.aliases.get(id);
    const here = this.current ?? 0, at = i => this.tracks[i]?.spotifyId === id;
    if (at(here)) return here;
    for (let i = here + 1; i < this.tracks.length; i++) if (at(i)) return i;
    for (let i = here - 1; i >= 0; i--) if (at(i)) return i;
    return undefined;
  }
  resetTrack(index) {
    clearTimeout(this.endTimer); this.endTimer = null; this.ended = false;
    this.pausedByHost = false;
    this.current = index; this.seen = false; this.lastPosition = null; this.lastMoveAt = Date.now();
  }
  // Starting a track or playlist brings the Spotify app to the front; nothing
  // else does. So Booth only starts a playlist when a set starts. Within the set
  // it moves with next, previous and seek, which leave Spotify in the background.
  async startTrack(index, position = 0) {
    const from = this.current, heard = this.seen, loaded = this.loaded;
    this.resetTrack(index);
    this.requested = { index, at: Date.now() };
    if (loaded && index === from && heard) { await this.app.seek(position); await this.app.resume(); return; }
    if (loaded && index === from + 1 && !position) {
      if (this.shuffle) this.requested.previousId = this.tracks[from].spotifyId;
      await this.app.next(); return;
    }
    if (loaded && index === from - 1 && !position) { await this.app.seek(0); await this.app.previous(); return; }
    const started = await this.app.play(this.tracks[index].spotifyId, this.context, position);
    this.loaded = true;
    if (position && !started?.positioned) await this.app.seek(position);
  }
  async pause() {
    clearTimeout(this.endTimer); this.endTimer = null;
    await this.app.pause();
    this.pausedByHost = true;
  }
  async resume() {
    await this.app.resume();
    this.pausedByHost = false;
  }
  async seek(position) { clearTimeout(this.endTimer); this.endTimer = null; this.ended = false; await this.app.seek(position); }
  async stop() {
    await this.pause();
    this.tracks = null; this.loaded = false;
  }
  setVolume(volume) { return this.app.setVolume(volume); }
  finish() {
    this.ended = true; clearTimeout(this.endTimer); this.endTimer = null;
    return this.app.pause().catch(() => {});
  }
  async status() {
    const last = this.tracks.length - 1;
    const track = () => this.tracks[this.current];
    const ended = () => ({ index: this.current, state: 'ended', position: track().duration, duration: track().duration, reachedEnd: true });
    if (this.ended) return ended();
    const raw = await this.app.status();
    if (this.ended) return ended();
    if (this.shuffle && raw.running && raw.state === 'stopped' && this.seen && this.lastPosition >= track().duration - 3) {
      if (this.current === last) return ended();
      return { outside: 'Spotify stopped before the shuffled set finished. Check the remaining downloads.' };
    }
    if (!raw.running || raw.state === 'stopped') return { index: this.current, state: 'idle', position: 0, duration: track().duration };
    if (this.shuffle) {
      if (!raw.shuffling || raw.repeating) await this.app.setup(undefined, true);
    } else if (raw.shuffling || raw.repeating) await this.app.setup().catch(() => {});
    let index = this.indexOf(raw.id);
    const requested = this.requested;
    if (requested) {
      const age = Date.now() - requested.at;
      if (this.shuffle && requested.previousId && raw.id !== requested.previousId && index !== undefined && index >= requested.index) {
        [this.tracks[requested.index], this.tracks[index]] = [this.tracks[index], this.tracks[requested.index]];
        index = requested.index;
      }
      if (index !== requested.index) {
        // Spotify can report the previous track for a few seconds after Booth asks for another
        // (longer when the start goes through Spotify's servers).
        if (age < 6000) return { index: requested.index, state: 'loading', position: 0, duration: this.tracks[requested.index].duration, passed: [] };
        // Spotify may play another release of the requested song (a relinked track ID).
        if (!this.shuffle && index === undefined && age < 12000) { this.aliases.set(raw.id, requested.index); index = requested.index; }
      }
      this.requested = null;
    }
    const nearEnd = this.lastPosition !== null && this.lastPosition >= track().duration - 3;
    // Spotify chooses the next song. Move it into the next running-order slot
    // so a shuffled transition never counts all intervening songs as skips.
    if (this.shuffle && index !== this.current) {
      if (this.current === last && this.seen) { await this.finish(); return ended(); }
      if (index === undefined) return { outside: 'Spotify left this shuffled playlist. Playback stopped.' };
      const slot = this.current + (this.seen ? 1 : 0);
      if (index < slot) return { outside: 'Spotify repeated an earlier track. Check the shuffled playlist.' };
      [this.tracks[slot], this.tracks[index]] = [this.tracks[index], this.tracks[slot]];
      index = slot;
    }
    // The same track twice in a row: Spotify moving on to the second copy looks
    // like the same track starting again from the beginning.
    if (!this.shuffle && index === this.current && nearEnd && raw.position < 3 && this.tracks[this.current + 1]?.spotifyId === raw.id) index = this.current + 1;
    if (index === undefined || index !== this.current) {
      // Moving on from the set's last track (past a marked final track, or Spotify
      // wrapping the playlist) means the set is over.
      if (this.current === last && this.seen) { await this.finish(); return ended(); }
      if (index === undefined) {
        if (!nearEnd || this.current >= last) {
          return { index: this.current, state: 'idle', position: 0, duration: track().duration,
            outside: 'Spotify is playing something that is not in this set. Someone may have used the Spotify app. Playback stopped.' };
        }
        index = this.current + 1; this.aliases.set(raw.id, index);
      }
    }
    const passed = [];
    if (index !== this.current) {
      // Spotify skips tracks it cannot play offline. Report those as skipped.
      if (index > this.current) for (let i = this.seen ? this.current + 1 : this.current; i < index; i++) passed.push(i);
      this.resetTrack(index);
    }
    const duration = raw.duration || track().duration;
    let state = raw.state === 'playing' ? 'playing' : raw.state === 'paused' ? 'paused' : 'idle';
    if (state === 'playing') {
      const moved = this.lastPosition === null ? raw.position > 0 : raw.position !== this.lastPosition;
      if (moved) { this.lastMoveAt = Date.now(); this.seen = true; }
      else if (Date.now() - this.lastMoveAt > 2500 || !this.seen) state = 'loading';
    }
    this.lastPosition = raw.position;
    if (this.current === last && this.seen) {
      const remaining = duration - raw.position;
      // Spotify stopped by itself at the end of the playlist.
      if (!this.pausedByHost && state === 'paused' && remaining <= 3) { await this.finish(); return ended(); }
      if (!this.pausedByHost && state === 'playing' && remaining <= 2.5 && !this.endTimer) {
        this.endTimer = setTimeout(() => this.finish(), Math.max(0, remaining - END_MARGIN) * 1000);
      }
    }
    return { index, position: raw.position, duration, name: raw.name, state, passed, reachedEnd: duration - raw.position <= 2 };
  }
}

// Local files (uploaded mixes and downloaded YouTube audio) play in the Booth
// page. Booth sends the page a numbered instruction; the page plays through the
// set's files in order and reports back. It never skips a broken file itself.
export class BrowserDeck extends EventEmitter {
  constructor({ staleAfter = 8000 } = {}) {
    // Numbering starts from the clock, so instructions stay in order across a service restart.
    super(); this.seq = Date.now(); this.desired = { seq: 0, tracks: null }; this.report = null; this.staleAfter = staleAfter;
  }
  push(change) {
    this.seq++; this.pushedAt = Date.now();
    this.desired = { ...this.desired, position: null, ...change, seq: this.seq };
    this.emit('deck', this.desired);
  }
  async begin({ tracks, index = 0, position = 0 }) {
    this.tracks = tracks;
    this.push({ tracks: tracks.map(track => ({ url: track.url, name: track.name })), index, position, playing: true });
  }
  async startTrack(index, position = 0) { this.push({ index, position, playing: true }); }
  async pause() { this.push({ playing: false }); }
  async resume() { this.push({ playing: true }); }
  async seek(position) { this.push({ position }); }
  async stop() { this.tracks = null; this.push({ tracks: null, index: 0, playing: false }); }
  async setVolume() {} // The page applies its own volume.
  receive(report) {
    if (report.seq === this.desired.seq) this.report = { ...report, at: Date.now() };
  }
  async status() {
    const { desired, report } = this;
    const duration = this.tracks?.[desired.index]?.duration || 0;
    const lost = { index: desired.index, state: 'idle', position: 0, duration,
      lost: 'The Booth page stopped playing audio. Keep it open, then click Play to pick up where it stopped.' };
    if (!report || report.seq !== desired.seq) {
      if (Date.now() - this.pushedAt > this.staleAfter) return lost;
      return { index: desired.index, state: 'loading', position: desired.position || 0, duration };
    }
    if (report.state === 'blocked') return { ...lost, lost: 'This browser blocked audio. Click Play on the Booth page to allow it.' };
    if (desired.playing && Date.now() - report.at > this.staleAfter) return lost;
    const state = ['playing', 'paused', 'loading', 'ended', 'error'].includes(report.state) ? report.state : 'idle';
    const reportedDuration = Number.isFinite(report.duration) && report.duration > 0 ? report.duration : duration;
    const position = Number.isFinite(report.position) ? report.position : 0;
    return { index: report.index, position, duration: reportedDuration, state, error: report.error,
      reachedEnd: state === 'ended' || reportedDuration - position <= 2 };
  }
}
