// Plays local audio files (uploaded mixes, downloaded YouTube audio) for the
// Booth service. The service sends numbered instructions; this plays through
// the set's files in order and reports what it is doing. A broken file is
// reported, never skipped here: the service decides whether to retry or skip.
const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';
const MEDIA_ERRORS = { 1: 'playback was interrupted', 2: 'the file could not be read', 3: 'the audio could not be decoded', 4: 'the file format is not supported' };

export class FileDeck {
  constructor(base, send) {
    this.base = base; this.send = send;
    this.seq = 0; this.tracks = null; this.index = 0; this.playing = false; this.ended = false; this.error = null; this.blocked = false;
    this.lastReport = 0;
    this.audio = new Audio(); this.audio.preload = 'auto';
    for (const type of ['playing', 'pause', 'waiting', 'seeked', 'loadedmetadata', 'canplay']) this.audio.addEventListener(type, () => this.report());
    this.audio.addEventListener('timeupdate', () => { if (Date.now() - this.lastReport > 1000) this.report(); });
    this.audio.addEventListener('ended', () => this.advance());
    this.audio.addEventListener('error', () => {
      if (!this.tracks || this.audio.src === SILENCE) return;
      this.error = MEDIA_ERRORS[this.audio.error?.code] || 'the file could not be played';
      this.report();
    });
    setInterval(() => this.report(), 2000);
  }
  // Call directly inside a click: browsers only allow sound after a user gesture.
  unlock(volume) {
    this.setVolume(volume);
    this.blocked = false;
    if (this.tracks) { if (this.playing) this.play(); return; }
    this.audio.src = SILENCE;
    this.audio.play().catch(() => {});
  }
  // This page no longer controls playback: go quiet and accept the latest instruction later.
  release() {
    this.seq = 0; this.tracks = null; this.playing = false;
    this.audio.pause(); this.audio.removeAttribute('src'); this.audio.load();
  }
  setVolume(volume) { this.audio.volume = Math.max(0, Math.min(1, volume / 100)); }
  apply(desired) {
    if (!desired || desired.seq <= this.seq) return;
    this.seq = desired.seq;
    if (!desired.tracks) {
      this.tracks = null; this.playing = false; this.ended = false; this.error = null;
      this.audio.pause(); this.audio.removeAttribute('src'); this.audio.load();
      return this.report();
    }
    const sameSet = JSON.stringify(this.tracks) === JSON.stringify(desired.tracks);
    this.tracks = desired.tracks; this.ended = false;
    if (!sameSet || desired.index !== this.index || this.error) this.load(desired.index, desired.position || 0);
    else if (desired.position !== null && desired.position !== undefined) this.audio.currentTime = desired.position;
    this.playing = desired.playing;
    if (this.playing) this.play(); else this.audio.pause();
    this.report();
  }
  load(index, position) {
    this.index = index; this.error = null;
    const url = new URL(this.tracks[index].url, this.base);
    if (position > 0) url.hash = `t=${position}`;
    this.audio.src = url.href;
  }
  play() {
    this.audio.play().then(() => { this.blocked = false; }).catch(error => {
      if (error.name === 'NotAllowedError') { this.blocked = true; this.report(); }
    });
  }
  advance() {
    if (!this.tracks) return;
    if (this.index + 1 < this.tracks.length) { this.load(this.index + 1, 0); this.play(); }
    else this.ended = true;
    this.report();
  }
  state() {
    if (!this.tracks) return 'idle';
    if (this.blocked) return 'blocked';
    if (this.error) return 'error';
    if (this.ended) return 'ended';
    if (this.audio.paused) return this.playing ? 'loading' : 'paused';
    if (this.audio.seeking || this.audio.readyState < 3) return 'loading';
    return 'playing';
  }
  report() {
    if (!this.seq) return;
    this.lastReport = Date.now();
    const duration = Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
    this.send({ seq: this.seq, index: this.index, position: this.ended ? duration : this.audio.currentTime || 0,
      duration, state: this.state(), error: this.error });
  }
}
