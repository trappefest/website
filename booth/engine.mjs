import { EventEmitter } from 'node:events';

const issue = message => Object.assign(new Error(message), { status: 502 });
const loadCancelled = () => Object.assign(new Error('Loading was cancelled.'), { status: 409, cancelled: true });
// A problem with one track (as opposed to the whole set). It is retried once,
// then skipped; see recoverTrack.
const trackIssue = (reason, index) => Object.assign(new Error(reason), { status: 502, track: true, reason, index });
const MAX_FAILED_IN_A_ROW = 3;
const SILENCE_LIMIT = 3 * 60000;
const START_LIMIT = 20000;
const IDLE_LIMIT = 10000;

// Booth owns the running order. Each DJ set plays on one deck: the Spotify app
// for Spotify sets, the Booth page for local files and downloaded YouTube audio.
// Everything plays offline from what "Prepare offline" saved on this laptop.
export class BoothEngine extends EventEmitter {
  constructor({ announce, getLineup, hasController, library, decks, pollEvery = 600 }) {
    super();
    this.announce = announce;
    this.getLineup = getLineup; this.hasController = hasController; this.library = library; this.decks = decks; this.pollEvery = pollEvery;
    this.lock = Promise.resolve(); this.locked = false; this.waiting = 0; this.load = null; this.commandsInFlight = 0;
    this.deck = null; this.activeTracks = null; this.resumePoint = null;
    this.state = { phase: 'idle', setId: null, loadingSetId: null, failedSetId: null, skipped: [], deck: null,
      position: 0, duration: 0, trackIndex: 0, trackCount: 0, trackName: '', autoAdvance: true, volume: null,
      resumable: false, error: null, completed: [], breakSeconds: 0, breakUntil: null, setRemaining: null };
  }
  // Seconds left in the active set from a track and position (for start-time estimates).
  remaining(index, position = 0, duration = this.activeTracks?.[index]?.duration || 0) {
    if (!this.activeTracks) return null;
    const later = this.activeTracks.slice(index + 1).reduce((sum, track) => sum + (track.duration || 0), 0);
    return Math.round(later + Math.max(0, duration - position));
  }
  snapshot() { return { ...this.state, checkedAt: Date.now() }; }
  update(value) { Object.assign(this.state, value); this.emit('state', this.snapshot()); }
  init() {
    this.timer = setInterval(() => this.poll(), this.pollEvery);
    this.timer.unref();
  }
  deckFor(set) { return set.source === 'spotify' ? this.decks.spotify : this.decks.browser; }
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
  assertNotLoading() {
    if (!this.load) return;
    const dj = this.getLineup().sets.find(s => s.id === this.state.loadingSetId)?.dj || 'the next DJ';
    throw Object.assign(new Error(`Still getting ${dj} ready. Cancel loading first, or wait.`), { status: 409 });
  }
  // `resume` picks up a set where it stopped (after the page closed, say),
  // rather than from its first track.
  async start(setId, autoAdvance = this.state.autoAdvance, { resume = false, volume } = {}) {
    this.load?.abort();
    if (Number.isFinite(volume)) this.state.volume = volume;
    return this.exclusive(() => this.startInternal(setId, autoAdvance, resume));
  }
  async cancelLoad() {
    if (!this.load) return;
    this.load.abort();
    await this.exclusive(async () => {});
  }
  async step(work, signal) {
    if (signal.aborted) throw loadCancelled();
    let onAbort;
    const aborted = new Promise((_, reject) => { onAbort = () => reject(loadCancelled()); signal.addEventListener('abort', onAbort, { once: true }); });
    try { return await Promise.race([work, aborted]); } finally { signal.removeEventListener('abort', onAbort); }
  }
  resetNight(set = null, autoAdvance = this.state.autoAdvance) {
    this.activeTracks = this.resumePoint = this.retry = null;
    this.update({ phase: set ? 'hold' : 'idle', setId: set?.id ?? null, autoAdvance,
      loadingSetId: null, failedSetId: null, deck: null, position: 0, duration: 0,
      trackIndex: 0, trackCount: 0, trackName: '', resumable: false, error: null,
      breakUntil: null, setRemaining: null, ...(!set && { completed: [], skipped: [] }) });
  }
  async startInternal(setId, autoAdvance, resume = false) {
    const set = this.getLineup().sets.find(s => s.id === setId);
    if (!set) throw issue('This DJ is no longer in the lineup.');
    if (['pause', 'pending'].includes(set.source)) {
      await this.stopDeck();
      return this.resetNight(set, autoAdvance);
    }
    const load = new AbortController(); const { signal } = load;
    const before = { phase: this.state.phase, error: this.state.error };
    let replacing = false;
    this.load = load;
    // A host can change Auto advance while the intro is playing.
    this.pendingAutoAdvance = autoAdvance;
    this.update({ phase: 'loading', loadingSetId: setId, error: null });
    const checkpoint = () => { if (signal.aborted) throw loadCancelled(); };
    const point = resume && this.resumePoint?.setId === setId ? this.resumePoint : null;
    try {
      // Read the saved set before stopping anything, so a set that cannot play
      // never interrupts the current one.
      const source = await this.step(this.library.tracksFor(set), signal);
      const shuffle = set.source === 'spotify' && set.shuffle === true;
      const tracks = [...source.tracks];
      if (shuffle) {
        // Start at a random track. The deck records Spotify’s actual order for recovery.
        const order = point?.order;
        if (order && order.length === tracks.length && order.every(t => tracks.some(x => x.spotifyId === t.spotifyId))) {
          tracks.splice(0, tracks.length, ...order);
        } else {
          for (let i = tracks.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
          }
        }
      }
      const deck = this.deckFor(set);
      checkpoint(); replacing = true;
      await this.stopDeck();
      checkpoint();
      if (set.announce && !point && this.announce) {
        this.update({ announcing: true, introUntil: Date.now() + set.introSeconds * 1000 });
        try {
          await this.announce(set, signal, this.state.volume);
        } catch {
          if (!signal.aborted) this.recordSkip(set, 'Announcement', 'Could not play the local introduction.');
        } finally { this.update({ announcing: false, introUntil: null }); }
        checkpoint();
        if (!this.hasController()) throw issue('Reconnect the Booth page before playing.');
      }
      this.deck = deck; this.activeTracks = tracks;
      const index = point ? Math.min(point.index, tracks.length - 1) : 0;
      const position = point && point.index < tracks.length ? Math.max(0, Math.floor(point.position - 3)) : 0;
      await deck.begin({ tracks, shuffle, context: source.context, volume: this.state.volume, index, position });
      checkpoint();
      this.update({ setId, failedSetId: null, loadingSetId: null, phase: 'loading', autoAdvance: this.pendingAutoAdvance, trackCount: tracks.length,
        trackIndex: index, trackName: tracks[index].name, duration: tracks[index].duration, position, deck: set.source === 'spotify' ? 'spotify' : 'browser',
        resumable: false, breakUntil: null, completed: this.state.completed.filter(id => id !== setId) });
      this.update({ setRemaining: this.remaining(index, position) });
      this.resumePoint = null;
      this.startedAt = this.loadingSince = this.lastAudioAt = Date.now(); this.idleSince = null;
      this.seenIndex = null; this.retry = null; this.playedCount = 0; this.failedInARow = 0;
      if (!point) for (const skip of source.unavailable) this.recordSkip(set, skip.name, skip.reason);
    } catch (error) {
      if (signal.aborted) {
        if (replacing) {
          // The previous set is gone: stay stopped on the cancelled DJ. Play restarts it.
          await this.stopDeck();
          this.update({ setId, loadingSetId: null, phase: 'stopped', error: null, deck: null,
            trackCount: 0, trackIndex: 0, trackName: '', duration: 0, position: 0 });
        } else this.update({ ...before, phase: before.phase === 'break' ? 'finished' : before.phase, loadingSetId: null }); // The previous set never stopped playing.
        throw loadCancelled();
      }
      this.update({ failedSetId: setId, loadingSetId: null });
      await this.fail(`${set.dj}: ${error.message}`); throw error;
    } finally { if (this.load === load) this.load = null; }
  }
  async stopDeck() {
    // Never cue another deck until the old one acknowledges stop.
    if (this.deck) {
      try { await this.deck.stop(); }
      catch (error) {
        this.update({ phase: 'error', loadingSetId: null, error: 'Could not stop playback. Check the player before continuing.' });
        throw error;
      }
    }
    this.deck = null;
    this.state.deck = null;
  }
  async fail(message, { resumable = false } = {}) {
    // Remember where the music stopped, so Play can pick up from there.
    if (this.activeTracks && this.state.setId) {
      this.resumePoint = { order: this.activeTracks, setId: this.state.setId, index: this.state.trackIndex, position: this.state.position };
    }
    this.update({ phase: 'error', error: message, resumable: resumable && Boolean(this.resumePoint) });
    if (this.deck) await this.deck.pause().catch(() => {});
  }
  async command(command, value) {
    if (command === 'auto') {
      if (this.load) this.pendingAutoAdvance = Boolean(value);
      // Switching Auto advance off during a break cancels the next DJ's automatic start.
      this.update({ autoAdvance: Boolean(value), ...(!value && this.state.phase === 'break' && { phase: 'finished', breakUntil: null }) });
      return;
    }
    if (command === 'break') {
      const seconds = Number(value);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 3600) throw issue('Use a break of 0 to 3600 seconds.');
      this.update({ breakSeconds: seconds, ...(this.state.phase === 'break' && { breakUntil: this.breakStartedAt + seconds * 1000 }) });
      return;
    }
    if (command === 'cancel') return this.cancelLoad();
    if (command === 'volume') {
      const volume = Number(value);
      if (!Number.isFinite(volume) || volume < 0 || volume > 100) throw issue('Invalid volume.');
      this.update({ volume });
      if (this.deck) await this.deck.setVolume(volume);
      return;
    }
    this.assertNotLoading();
    // Two quick clicks must not skip two DJs; only the background poll is waited for.
    if (this.commandsInFlight) throw Object.assign(new Error('Wait for the current playback change to finish.'), { status: 409 });
    this.commandsInFlight = 1;
    try { return await this.exclusive(() => this.runCommand(command, value)); }
    finally { this.commandsInFlight = 0; }
  }
  async runCommand(command, value) {
    if (command === 'stop') {
      await this.stopDeck();
      return this.resetNight();
    }
    if (!this.state.setId) throw issue('Start a DJ set first.');
    const restart = ['stopped', 'finished', 'error'].includes(this.state.phase) || !this.deck;
    if (command === 'set-next' || command === 'set-previous') return this.changeSet(command === 'set-next' ? 1 : -1);
    if (command === 'resume' && ['break', 'hold'].includes(this.state.phase)) return this.changeSet(1); // Play during a break: start the next DJ now.
    if (command === 'resume' && restart) return this.startInternal(this.state.setId, this.state.autoAdvance, true);
    if (restart) throw issue('Press Play to start this set again first.');
    if (command === 'seek') {
      if (!Number.isFinite(value) || value < 0 || value > this.state.duration) throw issue('Invalid playback position.');
      if (value >= this.state.duration - .25) return this.nextTrack();
      this.loadingSince = Date.now();
      await this.deck.seek(value);
      this.update({ position: value });
    } else if (command === 'next') return this.nextTrack();
    else if (command === 'previous') {
      const index = this.state.position > 5 ? this.state.trackIndex : Math.max(0, this.state.trackIndex - 1);
      await this.startTrack(index);
    } else if (command === 'pause') {
      await this.deck.pause(); this.update({ phase: 'paused' });
    } else if (command === 'resume') {
      this.loadingSince = Date.now();
      await this.deck.resume();
    } else throw issue('Unknown playback command.');
    await this.check();
  }
  async nextTrack() {
    if (this.state.trackIndex + 1 >= this.state.trackCount) return this.completeSet();
    await this.startTrack(this.state.trackIndex + 1); this.retry = null;
    await this.check();
  }
  async changeSet(direction) {
    const sets = this.getLineup().sets;
    const here = sets.findIndex(s => s.id === this.state.setId);
    if (here < 0) throw issue('The active DJ was removed. Choose another set.');
    const next = sets[here + direction];
    if (next) return this.startInternal(next.id, this.state.autoAdvance);
    if (direction > 0) { await this.stopDeck(); this.update({ phase: 'finished', position: this.state.duration }); }
  }
  async completeSet() {
    await this.stopDeck();
    this.update({ phase: 'finished', position: this.state.duration, setRemaining: 0, completed: [...new Set([...this.state.completed, this.state.setId])] });
    if (!this.state.autoAdvance) return;
    const sets = this.getLineup().sets, here = sets.findIndex(s => s.id === this.state.setId);
    // A break between sets: the next DJ starts automatically when it is over.
    if (!['pause', 'pending'].includes(sets[here + 1]?.source) && this.state.breakSeconds > 0 && here >= 0 && here + 1 < sets.length) {
      this.breakStartedAt = Date.now();
      return this.update({ phase: 'break', breakUntil: this.breakStartedAt + this.state.breakSeconds * 1000 });
    }
    await this.changeSet(1);
  }
  async startTrack(index, resumeAt = 0) {
    const track = this.activeTracks[index];
    await this.deck.startTrack(index, resumeAt);
    this.update({ trackIndex: index, trackName: track.name, duration: track.duration, position: resumeAt, phase: 'loading', setRemaining: this.remaining(index, resumeAt) });
    this.startedAt = this.loadingSince = Date.now(); this.idleSince = null; this.seenIndex = null;
  }
  async refresh() {
    const status = await this.deck.status();
    if (status.lost) throw Object.assign(issue(status.lost), { resumable: true });
    if (status.outside) throw issue(status.outside);
    const index = Number.isInteger(status.index) && status.index >= 0 && status.index < this.activeTracks.length ? status.index : this.state.trackIndex;
    // Tracks the deck moved past without playing (Spotify skips what it cannot play offline).
    for (const passed of status.passed || []) this.countSkip(this.activeTracks[passed]?.name || 'Unknown track', 'it is not playable offline');
    const changed = index !== this.state.trackIndex;
    if (changed) { this.startedAt = Date.now(); this.idleSince = null; }
    const playing = status.state === 'playing';
    if (playing) {
      if (this.seenIndex !== index) { this.seenIndex = index; this.playedCount++; this.failedInARow = 0; }
      this.lastAudioAt = Date.now();
      // A retried track that has played for a while is healthy again.
      if (this.retry?.index === index && Date.now() - this.retry.at > 30000) this.retry = null;
    }
    if (status.state === 'loading') this.loadingSince ||= Date.now(); else this.loadingSince = null;
    if (status.state === 'error') throw trackIssue(status.error || 'it could not be played', index);
    const reachedEnd = status.reachedEnd ?? (status.position >= (status.duration || 0) - 2);
    if (status.state === 'ended' && this.seenIndex !== index && !reachedEnd) throw trackIssue('it ended without playing', index);
    const track = this.activeTracks[index];
    this.update({ trackIndex: index, trackName: status.name || track.name, duration: status.duration || track.duration || 0,
      position: Math.max(0, status.position || 0),
      setRemaining: status.state === 'ended' ? 0 : this.remaining(index, status.position || 0, status.duration || track.duration || 0),
      phase: status.state === 'ended' ? 'finished' : playing ? 'playing' : status.state === 'paused' ? 'paused'
        : status.state === 'loading' || this.state.phase === 'loading' || changed ? 'loading' : this.state.phase });
    if (status.state === 'ended') return true;
    if (status.state === 'idle' && this.state.phase !== 'paused') {
      this.idleSince ||= Date.now();
      if (Date.now() - this.idleSince > IDLE_LIMIT && Date.now() - this.startedAt > IDLE_LIMIT) throw trackIssue('the audio stopped', index);
    } else this.idleSince = null;
    if (this.loadingSince && Date.now() - this.loadingSince > START_LIMIT) throw trackIssue('it did not start within 20 seconds', index);
    return false;
  }
  // refresh(), plus the track policy: a failing track is retried once from about
  // where it stopped, then skipped. Whole-set failures stop for a person.
  async check() {
    try { return await this.refresh(); }
    catch (error) {
      if (!error.track) throw error;
      try { await this.recoverTrack(error); }
      catch (failure) { if (!failure.cancelled && this.state.phase !== 'error') await this.fail(failure.message, failure); throw failure; }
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
  async recoverTrack(error) {
    const dj = this.currentSet()?.dj || 'This DJ';
    let index = error.index ?? this.state.trackIndex;
    const reason = error.reason;
    if (Date.now() - this.lastAudioAt > SILENCE_LIMIT) {
      throw issue(`${dj}: no audio for over three minutes (last problem: “${this.activeTracks[index]?.name}”, ${reason}). Needs a look: check the source, then retry this DJ or choose another.`);
    }
    if (this.retry?.index !== index) {
      this.retry = { index, at: Date.now() };
      const resumeAt = index === this.state.trackIndex && this.state.position > 5 ? Math.floor(this.state.position - 3) : 0;
      return this.startTrack(index, resumeAt);
    }
    // Still failing: skip it. The next track gets the same treatment if it fails too.
    this.countSkip(this.activeTracks[index].name, reason);
    index++;
    if (index >= this.state.trackCount) {
      if (!this.playedCount) throw issue(`${dj}: nothing in this set could be played. Needs a look: check the source, then retry this DJ or choose another.`);
      return this.completeSet();
    }
    this.retry = null;
    return this.startTrack(index);
  }
  // The poll is opportunistic: it yields to any running or queued command.
  async poll() {
    if (this.state.phase === 'break') return this.endBreak();
    if (this.locked || this.waiting || !this.state.setId || !this.deck || ['finished', 'error', 'stopped'].includes(this.state.phase)) return;
    return this.exclusive(async () => {
      try {
        if (!this.deck) return;
        // The page is the audio output for files. A Spotify set keeps playing without it;
        // if the next set needs the page and it is gone, that set stops and says so.
        if (this.deck === this.decks.browser && !this.hasController()) throw Object.assign(issue('The controlling Booth page disconnected. Click Play to pick up where it stopped.'), { resumable: true });
        if (!this.getLineup().sets.some(s => s.id === this.state.setId)) throw issue('The active DJ was removed. Choose another set.');
        if (await this.check()) await this.completeSet();
      } catch (error) { if (!error.cancelled && this.state.phase !== 'error') await this.fail(error.message, error); } // Keep the more specific message.
    });
  }
  // When the break is over, the next DJ in the current running order starts.
  async endBreak() {
    if (this.locked || this.waiting || Date.now() < this.state.breakUntil) return;
    return this.exclusive(async () => {
      if (this.state.phase !== 'break' || Date.now() < this.state.breakUntil) return;
      try { await this.changeSet(1); }
      catch (error) { if (!error.cancelled && this.state.phase !== 'error') await this.fail(error.message, error); }
    });
  }
  close() { this.load?.abort(); clearInterval(this.timer); }
}
