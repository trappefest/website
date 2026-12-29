import { spotifyUri, youtubeSource, moveSet, formatTime, startEstimates } from './core.mjs';
import { FileDeck } from './file-deck.mjs';

const pageBase = new URL('./', import.meta.url);
const endpoint = value => new URL(value.replace(/^\//, ''), pageBase);
const $ = id => document.getElementById(id);
const shapes = {
  play: '<path d="m8 5 11 7-11 7z" fill="currentColor" stroke="none"/>',
  pause: '<path d="M8 5v14M16 5v14" stroke-width="4"/>',
  previous: '<path d="M6 5v14m12-14L8 12l10 7z"/>',
  next: '<path d="M18 5v14M6 5l10 7-10 7z"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" stroke="none"/>',
  volume: '<path d="M4 9h4l5-4v14l-5-4H4zm12-1q5 4 0 8m3-11q8 7 0 14"/>',
};
const icon = name => `<svg viewBox="0 0 24 24" aria-hidden="true">${shapes[name]}</svg>`;
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
$('prev-track').innerHTML = icon('previous');
$('next-track').innerHTML = icon('next');
$('play-pause').innerHTML = icon('play');
$('volume-icon').innerHTML = icon('volume');

let token, lineup = { revision: 0, sets: [] }, engine = {}, activeId = null;
let playing = false, busy = false, ownsPlayback = false, currentDuration = 0, scrubbing = false;
let completed = new Set(), toastTimer, heartbeat, cancelling = false, skipsSeenUntil = 0;
let offline = { sets: {}, job: null, musicAssistant: {} }, latestDeck = null, volumeTimer;
// Local files and downloaded YouTube audio play here; Spotify sets play in the Spotify app.
const fileDeck = new FileDeck(pageBase, report => {
  if (ownsPlayback && token) api('/api/engine/report', { method: 'POST', body: JSON.stringify(report) }).catch(() => {});
});
const controllerId = crypto.randomUUID();
const activeSet = () => lineup.sets.find(s => s.id === activeId);
const autoAdvance = () => $('auto-advance').checked;
$('auto-advance').checked = localStorage.getItem('booth-auto') !== 'false';
$('auto-advance').onchange = async () => {
  localStorage.setItem('booth-auto', String(autoAdvance()));
  if (ownsPlayback && (activeId || engine.loadingSetId)) try { await command('auto', autoAdvance()); } catch (error) { showError(error.message); }
};
function setupMessage(message) {
  $('setup-result').textContent = message;
  $('setup-result').hidden = !message;
}
function showError(message) {
  if ($('setup-dialog').open) setupMessage(message);
  $('error-text').textContent = message;
  $('error').hidden = false;
}
function toast(message) {
  if ($('setup-dialog').open) setupMessage(message);
  $('toast').textContent = message; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 3500);
}
async function api(url, options = {}) {
  const response = await fetch(endpoint(url), { ...options, headers: {
    'Content-Type': 'application/json', 'X-Booth-Token': token || '', 'X-Booth-Owner': controllerId,
    ...options.headers,
  } });
  if (!response.headers.get('Content-Type')?.includes('application/json')) throw new Error('The local player service is not available here.');
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || 'The local service is unavailable.'), { cancelled: Boolean(data.cancelled) });
  return data;
}
$('night').onchange = async () => {
  const switchTo = $('night').value;
  $('night').value = lineup.name;
  await changeNight({ switchTo });
};
$('new-night').onclick = () => { $('night-form').reset(); $('night-dialog').showModal(); };
$('night-form').onsubmit = async event => {
  event.preventDefault();
  $('night-dialog').close();
  await changeNight({ create: $('night-name').value });
};
async function changeNight(action) {
  const revision = lineup.revision;
  const target = (action.create ?? action.switchTo).trim();
  if (!target || (action.create !== undefined && [lineup, ...lineup.others].some(n => n.name === target)))
    return showError('Choose a unique lineup name.');
  if (offline.job) return showError('Wait for offline setup to finish or cancel it in Offline setup.');
  const change = async stop => {
    try {
      if (revision !== lineup.revision) throw new Error('The lineup changed. Select it again.');
      if (stop) {
        if (!ownsPlayback) await claim(true);
        if (!ownsPlayback) throw new Error('Take control before switching.');
        if (engine.loadingSetId) applyEngine(await command('cancel'));
        applyEngine(await command('stop'));
      }
      await saveLineup([], action, revision);
      $('error').hidden = true;
      $('skip-notice').hidden = true;
    } catch (error) { showError(error.message); }
  };
  if (!engine.loadingSetId && !engine.deck && engine.phase !== 'break') return change(false);
  $('switch-copy').textContent = (ownsPlayback ? 'Stop playback' : 'Take control from the other tab and stop playback') + ' before opening ' + target + '?';
  $('switch-confirm').onclick = () => { $('switch-dialog').close(); change(true); };
  $('switch-dialog').showModal();
};
$('add-pause').onclick = () => openSetForm(null, 'pause');
async function saveLineup(sets, action = {}, revision = lineup.revision) {
  try {
    lineup = await api('/api/lineup', { method: 'PUT', body: JSON.stringify({ revision, sets, ...action }) });
    renderLineup(); renderPlayback(); renderConnection();
  } catch (error) {
    const data = await api('/api/bootstrap'); lineup = data.lineup; renderLineup();
    throw error;
  }
}

let lineupRenderKey;
function renderLineup() {
  const key = JSON.stringify([lineup.revision, activeId, engine.phase, engine.announcing, playing, busy, [...completed], offline.sets, engine.loadingSetId, engine.skipped?.length]);
  if (key === lineupRenderKey) return renderEstimates();
  lineupRenderKey = key;
  $('night').replaceChildren(...[lineup.name, ...(lineup.others || []).map(n => n.name)].sort().map(name => new Option(name, name)));
  $('night').value = lineup.name;
  $('set-count').textContent = String(lineup.sets.length).padStart(2, '0');
  $('lineup-summary').textContent = lineup.sets.length ? `${lineup.sets.length} ${lineup.sets.length === 1 ? 'slot' : 'slots'} · Estimates assume ${engine.phase === 'hold' ? 'you continue now' : activeId ? 'continuous playback' : 'you start now'}.` : 'A little planning. A lot more dancing.';
  $('empty-lineup').hidden = lineup.sets.length > 0;
  $('add-another').hidden = !lineup.sets.length;
  $('sets').innerHTML = lineup.sets.map((set, i) => {
    const active = set.id === activeId;
    const readiness = offline.sets[set.id];
    const source = { pause: 'Ⅱ Manual pause', pending: 'To add', spotify: 'Spotify', youtube: 'YouTube', file: 'Audio file', soundcheck: 'Sound check' }[set.source];
    const skips = engine.skipped?.filter(skip => skip.setId === set.id).length || 0;
    const missing = readiness?.unavailable?.length || 0;
    const extras = `${set.announce ? ' · INTRO' : ''}${set.shuffle ? ' · SHUFFLE' : ''}${missing ? ` · ${missing} UNAVAILABLE` : ''}${skips ? ` · ${skips} SKIPPED` : ''}`;
    return `<article class="set-row${active ? ' active' : ''}" draggable="true" data-id="${set.id}">
      <span class="grip" aria-hidden="true">⠿</span><span class="set-number">${String(i + 1).padStart(2, '0')}</span>
      <div class="set-copy"><div class="set-title-line"><span class="set-dj">${esc(set.dj)}</span>${active ? (engine.phase === 'hold' ? '<span class="playing-tag">WAITING</span>' : '<span class="playing-tag"><i></i> ON THE DECKS</span>') : ''}</div><p class="set-subtitle">${esc(set.title || set.filename || (set.source === 'pause' ? 'Wait for manual start' : 'A little bit of everything.'))}</p><span class="source-badge"><i class="source-dot ${set.source}"></i>${source}</span><span class="set-readiness${readiness?.ready ? ' ready' : ''}">${set.id === engine.loadingSetId ? (engine.announcing ? 'INTRODUCING…' : 'GETTING READY…') : completed.has(set.id) ? 'PLAYED' : esc(readiness?.label || '')}${extras}</span><span class="set-eta" data-eta="${set.id}"></span></div>
      <div class="set-actions"><div class="row-move"><button data-action="up" aria-label="Move ${esc(set.dj)} up" ${i === 0 ? 'disabled' : ''}>↑</button><button data-action="down" aria-label="Move ${esc(set.dj)} down" ${i === lineup.sets.length - 1 ? 'disabled' : ''}>↓</button></div><button class="row-edit" data-action="edit" aria-label="Edit ${esc(set.dj)}" title="${active && engine.phase !== 'hold' ? 'Finish this set before editing' : 'Edit set'}" ${active && engine.phase !== 'hold' ? 'disabled' : ''}>⋯</button><button class="row-play" data-action="play" ${active && engine.phase === 'hold' && ['pause','pending'].includes(set.source) ? 'disabled' : ''} aria-label="${active && playing ? 'Pause' : 'Play'} ${esc(set.dj)}" ${busy ? 'disabled' : ''}>${icon(active && playing ? 'pause' : 'play')}</button></div></article>`;
  }).join('');
  renderEstimates();
}
// Start times change every minute; only their text is updated, so buttons are never replaced under the pointer.
function renderEstimates() {
  const eta = startEstimates(lineup.sets, offline.sets, engine);
  for (const element of document.querySelectorAll('[data-eta]')) {
    const row = eta.get(element.dataset.eta);
    let text = '';
    if (row) {
      const label = row.earliest ? 'Earliest start' : 'Estimated start';
      const length = row.seconds >= 3600
        ? Math.floor(row.seconds / 3600) + 'h ' + Math.floor(row.seconds % 3600 / 60) + 'm ' + row.seconds % 60 + 's'
        : Math.floor(row.seconds / 60) + 'm ' + row.seconds % 60 + 's';
      const duration = row.seconds ? length.replace(/ 0s$/, '') + (row.planned ? ' planned' : ' play time') : 'duration unknown';
      text = `${label} ${clock(row.at)} · ${duration}`;
    }
    if (element.textContent !== text) element.textContent = text;
    element.hidden = !text;
  }
}

// When each upcoming set should start: now, plus what is left of the current set,
// plus the length of every set before it, plus a break between each pair of sets.
const clock = time => {
  const at = new Date(time), today = new Date();
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - today.setHours(0, 0, 0, 0)) / 86400000);
  return at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) + (days === 1 ? ' tomorrow' : days > 1 ? ` in ${days} days` : '');
};
function renderPlayback() {
  const set = activeSet();
  const index = lineup.sets.findIndex(s => s.id === activeId);
  const next = set ? lineup.sets[index + 1] : lineup.sets[0];
  document.querySelector('.deck').classList.toggle('is-playing', playing);
  const loadingSet = lineup.sets.find(s => s.id === engine.loadingSetId);
  const onBreak = engine.phase === 'break';
  const holding = engine.phase === 'hold' && ['pause', 'pending'].includes(set?.source);
  $('deck-status').textContent = holding ? (set?.source === 'pending' ? 'MISSING MUSIC · PLAY SKIPS THIS SLOT' : 'PAUSED · WAITING FOR MANUAL START') : onBreak ? `BREAK · ${(next?.dj || 'NEXT DJ').toUpperCase()} IN ${formatTime(Math.max(0, (engine.breakUntil - Date.now()) / 1000))}`
    : loadingSet ? `GETTING ${loadingSet.dj.toUpperCase()} READY` : busy || engine.phase === 'loading' ? 'GETTING THE MUSIC READY' : set ? playing ? 'LIVE FROM THE BOOTH' : engine.phase === 'finished' ? 'SET FINISHED' : engine.phase === 'stopped' ? 'STOPPED · PLAY TO RESTART THIS SET' : engine.phase === 'error' && engine.resumable ? 'STOPPED · PLAY TO PICK UP WHERE IT LEFT OFF' : 'TAKING A BREATHER' : 'READY WHEN YOU ARE';
  $('source-label').textContent = set ? ({pause:'LIVE EVENT',pending:'NEEDS MUSIC',spotify:'SPOTIFY',youtube:'YOUTUBE',file:'LOCAL AUDIO',soundcheck:'SOUND CHECK'})[set.source] : 'THE BOOTH / 01';
  if (engine.announcing && loadingSet) $('deck-status').textContent = 'INTRODUCING · ' + loadingSet.dj.toUpperCase();
  else if (!set && lineup.sets.length) $('deck-status').textContent = 'READY · ' + lineup.name.toUpperCase();
  $('now-dj').textContent = set ? set.dj : lineup.sets.length ? lineup.name : 'Your night. Your lineup.';
  $('now-title').textContent = set ? set.title || set.filename || (holding ? 'Press Play when it’s time to continue.' : 'Good music, good company.') : lineup.sets.length ? 'Choose a slot or press Play to begin.' : 'Add the first DJ to get things rolling.';
  $('track-meta').hidden = !['spotify', 'youtube'].includes(set?.source) || !engine.trackName;
  $('track-name').textContent = set ? `${engine.trackName}${engine.trackCount > 1 ? ` · ${engine.trackIndex + 1} / ${engine.trackCount}` : ''}` : '';
  $('spotify-cover').hidden = true;
  // While a DJ set loads, the main button cancels it — even during this page's own request.
  $('play-pause').innerHTML = icon(loadingSet ? 'stop' : playing ? 'pause' : 'play');
  $('play-pause').setAttribute('aria-label', loadingSet ? `Cancel loading ${loadingSet.dj}` : onBreak ? 'Start the next DJ now' : playing ? 'Pause' : 'Play');
  $('play-pause').title = loadingSet ? 'Cancel loading' : onBreak ? 'Start the next DJ now' : '';
  $('play-pause').disabled = loadingSet ? !ownsPlayback || cancelling : busy || !ownsPlayback || (!set && !lineup.sets.length);
  if (holding) {
    $('play-pause').disabled ||= !next;
    $('play-pause').title = next ? 'Continue to ' + next.dj : 'End of lineup';
    $('play-pause').setAttribute('aria-label', $('play-pause').title);
  }
  const hasTracks = engine.trackCount > 1;
  $('prev-track').disabled = busy || !ownsPlayback || !hasTracks;
  $('next-track').disabled = busy || !ownsPlayback || !hasTracks;
  $('prev-set').disabled = busy || !ownsPlayback || index <= 0;
  $('next-set').disabled = busy || !ownsPlayback || !set;
  $('next-set').textContent = set && !next ? 'Finish the night ↗' : 'Next DJ →';
  $('next-dj').textContent = next ? next.dj : set ? 'Last one. Make it count.' : 'Something good, probably.';
  $('seek').disabled = busy || !set || !ownsPlayback || !currentDuration;
}


const command = (command, value) => api('/api/engine/command', { method: 'POST', body: JSON.stringify({ command, value }) });
function applyEngine(value) {
  const wasBusy = playbackInUse();
  engine = value; activeId = engine.setId; playing = engine.phase === 'playing';
  completed = new Set(engine.completed || []);
  if (document.activeElement !== $('break-seconds')) $('break-seconds').value = engine.breakSeconds ?? 0;
  if (engine.error) showError(engine.error);
  showSkips();
  updateProgress(engine.position || 0, engine.duration || 0);
  renderLineup(); renderPlayback();
  if (wasBusy !== playbackInUse() || !connectionRendered) renderConnection();
}
// Skipped tracks are not errors: the music carries on. Say what was skipped, once.
function showSkips() {
  const fresh = (engine.skipped || []).filter(skip => skip.at > skipsSeenUntil);
  if (!fresh.length) return;
  skipsSeenUntil = fresh.at(-1).at;
  const latest = fresh.at(-1);
  const where = latest.dj ? ` in ${latest.dj}’s set` : '';
  $('skip-text').textContent = fresh.length === 1
    ? `Skipped “${latest.track}”${where}: ${latest.reason}. The music carried on.`
    : `Skipped ${fresh.length} tracks${where} (latest: “${latest.track}”, ${latest.reason}). The music carried on.`;
  $('skip-notice').hidden = false;
}
$('dismiss-skip').onclick = () => $('skip-notice').hidden = true;
async function claimLease(takeover) {
  try {
    await api('/api/lease', { method: 'POST', body: JSON.stringify({ id: controllerId, takeover }) });
    ownsPlayback = true;
  } catch { loseControl(); }
  $('observer').hidden = ownsPlayback;
}
async function claim(takeover = false) {
  const before = ownsPlayback;
  await claimLease(takeover);
  if (ownsPlayback && !before) {
    fileDeck.apply(latestDeck);
    $('error').hidden = true;
    renderPlayback(); renderConnection();
  } // Pick up whatever should be playing now.
}
function loseControl() {
  ownsPlayback = false; fileDeck.release(); $('observer').hidden = false; renderPlayback(); renderConnection();
}
window.addEventListener('pagehide', () => {
  clearInterval(heartbeat); fileDeck.release();
  if (ownsPlayback && token) fetch(endpoint('/api/release'), { method: 'POST', keepalive: true,
    headers: { 'X-Booth-Token': token, 'X-Booth-Owner': controllerId } }).catch(() => {});
});
$('check-control').onclick = $('take-control').onclick = async () => { await claim(true); if (ownsPlayback) toast('You have the decks. Click Play to enable this page’s audio.'); };
let connectionRendered = false, lastSpotifyRows;
function playbackInUse() {
  return Boolean(engine.deck || engine.loadingSetId || engine.phase === 'break');
}
function renderConnection() {
  connectionRendered = true;
  const sets = lineup.sets.filter(s => s.source !== 'pause').map(set => offline.sets[set.id] || { ready: false });
  const ready = sets.filter(item => item.ready).length;
  const saved = sets.filter(item => item.saved && !item.ready).length;
  const allReady = sets.length > 0 && ready === sets.length;
  const job = offline.job;
  $('connection-button').classList.toggle('ready', allReady);
  $('connection-label').textContent = job ? (job.kind === 'check' ? 'Checking offline…' : 'Preparing offline…')
    : !sets.length ? 'Offline setup' : allReady ? 'Ready offline' : saved ? (ready ? `${ready} ready · ${saved} to check` : `${saved} playlists saved · Check offline`) : `${ready} of ${sets.length} ready offline`;
  $('offline-status').textContent = allReady ? 'Ready for a night with no internet.' : 'Get ready for a night with no internet.';
  $('offline-description').textContent = sets.length ? `${ready} of ${sets.length} sets ready offline.` : 'Add DJs first, then prepare them here.';
  $('offline-summary').textContent = allReady ? 'Every set is ready to play offline.' : sets.length ? `${ready} of ${sets.length} sets ready offline. The lineup shows what each one still needs.` : 'Add DJs to the lineup first.';
  if (saved) {
    const summary = [ready && `${ready} ready offline`, `${saved} Spotify playlists saved for offline checking`,
      sets.length > ready + saved && `${sets.length - ready - saved} sets still need attention`].filter(Boolean).join(' · ');
    $('offline-description').textContent = $('offline-summary').textContent = summary;
  }
  document.querySelector('#setup-dialog .setup-state').classList.toggle('ready', allReady);
  $('setup-open').innerHTML = allReady ? 'Review ↗' : 'Set up ↗';
  const ma = offline.musicAssistant || {};
  $('ma-state').textContent = offline.spotifyWeb?.connected && !ma.connected ? 'Booth can read accessible playlists directly through Spotify.' : ma.connected ? 'Music Assistant connected: Spotify playlists can be read.'
    : ma.configured ? 'Music Assistant is not answering. Start it (bash music-assistant-trial/start.sh) to read Spotify playlists.' : 'Spotify playlists are read through your local Music Assistant. Connect it once.';
  $('connect-engine').hidden = Boolean(ma.connected || offline.spotifyWeb?.connected);
  const web = offline.spotifyWeb || {};
  $('spotify-web-off').hidden = Boolean(web.connected); $('spotify-web-on').hidden = !web.connected;
  if (web.redirectUri) $('spotify-redirect').textContent = web.redirectUri;
  if (web.clientId && !$('spotify-client-id').value) $('spotify-client-id').value = web.clientId;
  $('spotify-web-state').textContent = web.connected ? `Connected. Online, Spotify sets start without the Spotify window.${web.lastError ? ` The last online start didn’t work (${web.lastError}), so Booth used the Spotify app instead.` : ''}` : '';
  $('job-box').hidden = !job;
  $('job-label').textContent = job ? `${job.kind === 'check' ? 'Checking' : 'Preparing'}: ${job.label}` : '';
  $('prepare-offline').disabled = Boolean(job) || !ownsPlayback;
  $('check-offline').disabled = Boolean(job) || !ownsPlayback || playbackInUse();
  $('stop-for-check').hidden = !playbackInUse() || !ownsPlayback || Boolean(job);
  $('stop-for-check').disabled = Boolean(engine.loadingSetId);
  $('check-control').hidden = ownsPlayback;
  const spotifySets = lineup.sets.filter(set => set.source === 'spotify');
  const spotifyRows = spotifySets.length ? spotifySets.map(set => `<div class="spotify-row"><span><b>${esc(set.dj)}</b><small>${esc(offline.sets[set.id]?.label || '')}</small>${offline.sets[set.id]?.saved ? `<label class="verified"><input type="checkbox" data-tested="${set.id}" ${offline.sets[set.id].confirmed ? 'checked' : ''} ${job || !ownsPlayback ? 'disabled' : ''}> I tested this playlist offline</label>` : ''}</span><button class="text-button" data-open-spotify="${set.id}">Open in Spotify ↗</button></div>`).join('')
    : '<p class="field-help">No Spotify sets in the lineup.</p>';
  if (spotifyRows !== lastSpotifyRows) {
    $('spotify-list').innerHTML = spotifyRows;
    lastSpotifyRows = spotifyRows;
  }
}
// Must run directly in the click: browsers only allow sound after a user gesture.
function enableAudio() { fileDeck.unlock(Number($('volume').value)); }
async function startSet(id, { resume = false } = {}) {
  if (busy) return;
  if (!ownsPlayback) return showError('This tab is in view-only mode. Use Take control first.');
  enableAudio();
  busy = true; $('error').hidden = true; renderPlayback(); renderLineup();
  try {
    applyEngine(await api('/api/engine/start', { method: 'POST', body: JSON.stringify({ setId: id, autoAdvance: autoAdvance(), resume, volume: Number($('volume').value) }) }));
  } catch (error) { reportFailure(error); }
  finally { busy = false; renderPlayback(); renderLineup(); }
}
function reportFailure(error) {
  if (error.cancelled) toast('Loading cancelled.'); else showError(error.message);
}
async function cancelLoad() {
  if (cancelling || !ownsPlayback) return;
  cancelling = true; renderPlayback();
  try { applyEngine(await command('cancel')); }
  catch (error) { showError(error.message); }
  finally { cancelling = false; renderPlayback(); }
}
async function togglePlayback() {
  if (engine.loadingSetId) return cancelLoad();
  if (busy || !ownsPlayback) return;
  if (engine.phase === 'hold' && activeSet() && !['pause', 'pending'].includes(activeSet().source)) return startSet(activeId);
  if (!activeSet() || ['error', 'finished', 'stopped'].includes(engine.phase)) return startSet(engine.failedSetId || activeId || lineup.sets[0]?.id, { resume: true });
  if (!playing) enableAudio();
  await runCommand(playing ? 'pause' : 'resume');
}
async function runCommand(name, value) {
  if (busy || !ownsPlayback) return;
  busy = true; $('error').hidden = true; renderPlayback(); renderLineup();
  try { applyEngine(await command(name, value)); }
  catch (error) { reportFailure(error); }
  finally { busy = false; renderPlayback(); renderLineup(); }
}
async function changeSet(direction) {
  if (busy || !ownsPlayback) return;
  enableAudio();
  await runCommand(direction > 0 ? 'set-next' : 'set-previous');
}
$('play-pause').onclick = togglePlayback;
$('prev-set').onclick = () => changeSet(-1);
$('next-set').onclick = () => changeSet(1);
$('prev-track').onclick = () => runCommand('previous');
$('next-track').onclick = () => runCommand('next');
$('dismiss-error').onclick = () => $('error').hidden = true;
function updateProgress(position, duration) {
  currentDuration = Number.isFinite(duration) ? duration : 0;
  $('elapsed').textContent = formatTime(position);
  $('duration').textContent = duration > 0 ? formatTime(duration) : '–:––';
  if (!scrubbing) $('seek').value = duration > 0 ? Math.min(1000, position / duration * 1000) : 0;
  $('seek').disabled = busy || !activeSet() || !ownsPlayback || !currentDuration;
}
$('seek').oninput = () => { scrubbing = true; };
$('seek').onblur = () => { scrubbing = false; };
$('seek').onchange = () => { scrubbing = false; return runCommand('seek', Number($('seek').value) / 1000 * currentDuration); };
// Starts at full volume; after that, the host's own setting is remembered. (A new key leaves the old low default behind.)
$('volume').value = localStorage.getItem('booth-volume-level') || '100';
$('volume-value').textContent = `${$('volume').value}%`;
$('volume').oninput = () => {
  $('volume-value').textContent = `${$('volume').value}%`;
  localStorage.setItem('booth-volume-level', $('volume').value);
  if (!ownsPlayback) return;
  fileDeck.setVolume(Number($('volume').value));
  // The Spotify app has its own volume; keep it in step, without flooding it.
  clearTimeout(volumeTimer);
  volumeTimer = setTimeout(() => command('volume', Number($('volume').value)).catch(() => {}), 150);
};
$('break-seconds').onchange = async () => {
  const seconds = Math.round(Number($('break-seconds').value));
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > 3600) { $('break-seconds').value = engine.breakSeconds ?? 0; return showError('Use a break of 0 to 3600 seconds.'); }
  if (!ownsPlayback) { $('break-seconds').value = engine.breakSeconds ?? 0; return showError('This tab is in view-only mode. Use Take control first.'); }
  try { applyEngine(await command('break', seconds)); toast(seconds ? `A ${seconds}-second break between sets.` : 'No break between sets.'); }
  catch (error) { showError(error.message); }
};
// Start times follow the clock; the break counts down.
setInterval(() => { renderLineup(); if (engine.phase === 'break') renderPlayback(); }, 1000);
$('soundcheck').onclick = async () => {
  try { await saveLineup([...lineup.sets, { id: crypto.randomUUID(), dj: 'Sound check', title: 'Four seconds. A gentle little beat.', source: 'soundcheck' }]); toast('Sound check added.'); }
  catch (error) { showError(error.message); }
};
let canAnnounce = false, preview, previewVersion = 0;
function stopPreview() {
  previewVersion++;
  preview?.pause(); preview = null;
  $('intro-preview').textContent = 'Preview';
  $('intro-status').textContent = '';
}
function introFields() {
  stopPreview();
  $('intro-settings').hidden = !$('announce').checked;
  $('intro-text').placeholder = 'Introducing… ' + ($('dj-input').value.trim() || 'DJ name');
  $('intro-level').textContent = $('intro-volume').value + '%';
}
function prepareIntro(set) {
  return api('/api/announcement', { method: 'POST', body: JSON.stringify({ dj: set.dj, introText: set.introText }) });
}
$('set-dialog').addEventListener('close', stopPreview);
$('announce').onchange = $('intro-text').oninput = $('dj-input').oninput = introFields;
$('intro-volume').oninput = () => {
  $('intro-level').textContent = $('intro-volume').value + '%';
  if (preview) preview.volume = $('intro-volume').value * $('volume').value / 10000;
};
$('intro-preview').onclick = async () => {
  if (preview) return stopPreview();
  const version = ++previewVersion;
  const player = preview = new Audio();
  $('intro-preview').textContent = 'Stop';
  $('intro-status').textContent = 'Preparing on this Mac…';
  try {
    const dj = $('dj-input').value.trim();
    if (!dj) throw new Error('Enter the DJ name first.');
    const clip = await prepareIntro({ dj, introText: $('intro-text').value.trim() });
    if (version !== previewVersion) return;
    player.src = endpoint(clip.url);
    player.volume = $('intro-volume').value * $('volume').value / 10000;
    player.onended = stopPreview;
    $('intro-status').textContent = 'Preview · ' + clip.duration.toFixed(1) + ' seconds';
    await player.play();
  } catch (error) {
    if (version !== previewVersion) return;
    stopPreview(); $('intro-status').textContent = error.message;
  }
};
function sourceChanged() {
  const source = document.querySelector('input[name=source]:checked').value;
  const link = ['spotify', 'youtube'].includes(source);
  $('dj-label').textContent = source === 'pause' ? 'Event name' : 'DJ name';
  $('dj-input').placeholder = source === 'pause' ? 'e.g. Midnight countdown' : 'e.g. DJ Rourou';
  $('link-field').hidden = !link; $('file-field').hidden = source !== 'file';
  $('intro-field').hidden = !canAnnounce || ['pause','pending'].includes(source);
  introFields();
  $('shuffle-field').hidden = source !== 'spotify';
  $('spotify-options').hidden = source !== 'spotify' || $('shuffle').checked;
  $('url-input').required = link;
  $('url-input').placeholder = source === 'spotify' ? 'Paste a Spotify playlist link' : 'Paste a YouTube or YouTube Music link';
  $('link-help').textContent = source === 'spotify' ? 'Use a playlist the host’s Spotify account can access.' : 'Public playlists and individual videos. Unavailable items need fixing before the set can play.';
}
let formRevision;
function openSetForm(id, initialSource = 'spotify') {
  formRevision = lineup.revision;
  const set = lineup.sets.find(s => s.id === id);
  $('set-form').reset(); $('edit-id').value = id || ''; $('form-error').hidden = true;
  $('spotify-options').open = false; $('shuffle').checked = Boolean(set?.shuffle);
  $('file-label').textContent = set?.filename || 'Choose your mix';
  $('dj-input').value = set?.dj || ''; $('title-input').value = set?.title || '';
  $('announce').checked = Boolean(set?.announce);
  $('intro-text').value = set?.introText || '';
  $('intro-volume').value = set?.introVolume ?? 100;
  $('url-input').value = set?.url || ''; $('final-track-input').value = set?.finalTrack || '';
  document.querySelector(`input[name=source][value="${set?.source === 'soundcheck' ? 'file' : set?.source || initialSource}"]`).checked = true;
  $('form-title').textContent = set ? 'Edit lineup slot' : initialSource === 'pause' ? 'Plan a pause' : 'Who’s on next?';
  $('save-set').innerHTML = set ? 'Save changes <span>→</span>' : 'Add to the lineup <span>→</span>';
  $('delete-set')?.remove();
  if (set) {
    const remove = document.createElement('button'); remove.id = 'delete-set'; remove.type = 'button'; remove.className = 'text-button'; remove.textContent = 'Remove this set';
    remove.onclick = async () => { try { await saveLineup(lineup.sets.filter(s => s.id !== id), {}, formRevision); $('set-dialog').close(); } catch (error) { $('form-error').textContent = error.message; $('form-error').hidden = false; } };
    $('set-form').append(remove);
  }
  sourceChanged(); $('set-dialog').showModal();
}
for (const id of ['add-set', 'first-set', 'add-another']) $(id).onclick = () => openSetForm();
for (const button of document.querySelectorAll('[data-close]')) button.onclick = () => $(button.dataset.close).close();
$('shuffle').onchange = sourceChanged;
for (const input of document.querySelectorAll('input[name=source]')) input.onchange = sourceChanged;
$('file-input').onchange = () => $('file-label').textContent = $('file-input').files[0]?.name || 'Choose your mix';
$('url-input').addEventListener('input', () => {
  const source = spotifyUri($('url-input').value) ? 'spotify' : youtubeSource($('url-input').value) ? 'youtube' : null;
  if (source) { document.querySelector(`input[name=source][value=${source}]`).checked = true; sourceChanged(); }
});
$('set-form').onsubmit = async event => {
  event.preventDefault();
  const source = document.querySelector('input[name=source]:checked').value;
  const id = $('edit-id').value || crypto.randomUUID();
  const existing = lineup.sets.find(s => s.id === id);
  const set = { id, dj: $('dj-input').value.trim(), title: $('title-input').value.trim(), source };
  const button = $('save-set'); button.disabled = true; $('form-error').hidden = true;
  try {
    stopPreview();
    if (!set.dj) throw new Error('Give this DJ a name.');
    if (source === 'spotify') {
      set.url = spotifyUri($('url-input').value);
      set.shuffle = $('shuffle').checked;
      set.finalTrack = !set.shuffle && $('final-track-input').value.trim() ? spotifyUri($('final-track-input').value, 'track') : '';
      if (!set.url) throw new Error('Paste a Spotify playlist link, rather than a track or album.');
      if (!set.shuffle && $('final-track-input').value.trim() && !set.finalTrack) throw new Error('The final-track link must point to a Spotify track.');
    } else if (source === 'youtube') {
      set.url = $('url-input').value.trim();
      if (!youtubeSource(set.url)) throw new Error('Paste a valid YouTube or YouTube Music playlist/video link.');
    } else if (source === 'file') {
      const file = $('file-input').files[0];
      if (file) {
        if (file.size > 1024 ** 3) throw new Error('Choose a file smaller than 1 GB.');
        button.textContent = 'Saving audio to this laptop…';
        Object.assign(set, await api('/api/audio', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) }, body: file }));
      } else if (existing?.source === 'file') { set.file = existing.file; set.filename = existing.filename; }
      else if (existing?.source === 'soundcheck') set.source = 'soundcheck';
      else throw new Error('Choose an audio file first.');
    }
    if (!canAnnounce && existing?.announce && !['pause','pending'].includes(source)) throw new Error('Edit this announcement on the festival Mac.');
    if (canAnnounce && $('announce').checked && !['pause','pending'].includes(source)) {
      button.textContent = 'Preparing announcement…';
      Object.assign(set, { announce: true, introText: $('intro-text').value.trim(), introVolume: Number($('intro-volume').value) });
      await prepareIntro(set);
    }
    await saveLineup(existing ? lineup.sets.map(s => s.id === id ? set : s) : [...lineup.sets, set], {}, formRevision);
    $('set-dialog').close(); toast(existing ? 'Set updated.' : `${set.dj} is on the lineup.`);
  } catch (error) { $('form-error').textContent = error.message; $('form-error').hidden = false; }
  finally { button.disabled = false; button.innerHTML = existing ? 'Save changes <span>→</span>' : 'Add to the lineup <span>→</span>'; }
};

$('sets').onclick = async event => {
  const button = event.target.closest('button[data-action]'); const row = button?.closest('[data-id]');
  if (!row) return;
  const id = row.dataset.id;
  try {
    if (button.dataset.action === 'play' && id === activeId && engine.phase === 'hold' && ['pause', 'pending'].includes(activeSet()?.source)) return;
    if (button.dataset.action === 'play') return id === activeId && !engine.loadingSetId ? togglePlayback() : startSet(id);
    if (button.dataset.action === 'edit') return openSetForm(id);
    const index = lineup.sets.findIndex(s => s.id === id);
    const target = lineup.sets[index + (button.dataset.action === 'up' ? -1 : 1)];
    if (target) await saveLineup(moveSet(lineup.sets, id, target.id));
  } catch (error) { showError(error.message); }
};
let draggedId;
$('sets').addEventListener('dragstart', event => {
  if (event.target.closest('button')) { event.preventDefault(); return; }
  const row = event.target.closest('[data-id]'); if (!row) return;
  draggedId = row.dataset.id; event.dataTransfer.setData('text/plain', draggedId); event.dataTransfer.effectAllowed = 'move'; row.classList.add('dragging');
});
$('sets').addEventListener('dragover', event => { event.preventDefault(); const row = event.target.closest('[data-id]'); document.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over')); row?.classList.add('drag-over'); });
$('sets').addEventListener('dragend', () => { draggedId = null; document.querySelectorAll('.dragging,.drag-over').forEach(el => el.classList.remove('dragging', 'drag-over')); });
$('sets').addEventListener('drop', async event => {
  event.preventDefault(); const row = event.target.closest('[data-id]');
  if (!row || !draggedId) return;
  try { await saveLineup(moveSet(lineup.sets, draggedId, row.dataset.id)); } catch (error) { showError(error.message); }
});


for (const id of ['setup-open', 'connection-button']) $(id).onclick = () => { renderConnection(); $('setup-dialog').showModal(); };
$('connect-engine').onclick = async () => {
  try {
    const data = await api('/api/engine/connect', { method: 'POST', body: '{}' });
    location.assign(data.url);
  } catch (error) { showError(error.message); }
};
async function startJob(path) {
  setupMessage('');
  try { offline = await api(path, { method: 'POST', body: '{}' }); renderConnection(); renderLineup(); }
  catch (error) { showError(error.message); }
}
$('prepare-offline').onclick = () => startJob('/api/offline/prepare');
$('connect-spotify').onclick = async () => {
  try { location.assign((await api('/api/spotify/connect', { method: 'POST', body: JSON.stringify({ clientId: $('spotify-client-id').value.trim() }) })).url); }
  catch (error) { showError(error.message); }
};
$('disconnect-spotify').onclick = () => api('/api/spotify/disconnect', { method: 'POST', body: '{}' })
  .then(() => toast('Spotify disconnected. Sets start through the Spotify app.')).catch(error => showError(error.message));
// Back from Spotify's login page.
if (location.hash === '#spotify-connected') toast('Spotify connected. Online, Spotify sets now start without the Spotify window.');
else if (location.hash.startsWith('#spotify-error=')) showError(decodeURIComponent(location.hash.slice('#spotify-error='.length)));
if (location.hash.startsWith('#spotify-')) history.replaceState(null, '', location.pathname + location.search);
$('stop-for-check').onclick = () => runCommand('stop');
$('check-offline').onclick = () => startJob('/api/offline/check');
$('cancel-job').onclick = () => api('/api/offline/cancel', { method: 'POST', body: '{}' }).catch(error => showError(error.message));
$('spotify-list').onchange = async event => {
  const input = event.target;
  if (!input.dataset.tested) return;
  input.disabled = true;
  try {
    offline = await api('/api/offline/confirm', { method: 'POST', body: JSON.stringify({
      setId: input.dataset.tested, confirmed: input.checked, revision: lineup.revision
    }) });
    renderLineup(); renderConnection();
  } catch (error) { lastSpotifyRows = null; renderConnection(); showError(error.message); }
};
$('spotify-list').onclick = event => {
  const button = event.target.closest('[data-open-spotify]');
  if (button) api('/api/offline/open-spotify', { method: 'POST', body: JSON.stringify({ setId: button.dataset.openSpotify }) })
    .then(() => toast('Opened in Spotify. Switch on Download for this playlist.')).catch(error => showError(error.message));
};
function jobFinished(result) {
  if (result.cancelled) return toast(result.kind === 'check' ? 'Offline check cancelled.' : 'Preparing cancelled.');
  if (result.error) return showError(result.error);
  const missing = lineup.sets.filter(set => offline.sets[set.id]?.unavailable?.length);
  if (missing.length) {
    $('skip-text').textContent = `Some tracks are unavailable and will be skipped: ${missing.map(set => `${set.dj} (${offline.sets[set.id].unavailable.map(u => `“${u.name}”`).join(', ')})`).join('; ')}. Ask the DJ for a replacement if it matters.`;
    $('skip-notice').hidden = false;
  }
  if (result.problems?.length) showError(`${result.kind === 'check' ? 'Offline check' : 'Preparing'}: ${result.problems.join(' · ')}`);
  else toast(result.kind === 'check' ? 'Offline check complete. Review any skipped tracks before the event.' : 'Prepared. Now download the Spotify playlists, then check offline.');
}
document.addEventListener('keydown', event => {
  // Space never cancels a load by accident; that takes a deliberate click.
  if (event.code !== 'Space' || engine.loadingSetId || event.target.matches('select,input,textarea,button,summary,a') || document.querySelector('dialog[open]')) return;
  event.preventDefault(); togglePlayback();
});
async function init() {
  try {
    const bootstrap = await api('/api/bootstrap'); canAnnounce = bootstrap.announcements; token = bootstrap.token; lineup = bootstrap.lineup; engine = bootstrap.engine || {};
    offline = bootstrap.offline || offline; latestDeck = bootstrap.deck;
    skipsSeenUntil = engine.skipped?.at(-1)?.at || 0; // Earlier skips stay counted on each row, without a fresh notice.
    await claimLease(false); heartbeat = setInterval(() => claim(), 4000);
    // After a reload, pick up whatever the page should be playing. If the browser
    // wants a click before sound, Booth reports it and Play continues.
    if (ownsPlayback) fileDeck.apply(latestDeck);
    const events = new EventSource(endpoint('/api/events'));
    events.addEventListener('lineup', event => {
      lineup = JSON.parse(event.data);
      setupMessage(''); renderLineup(); renderPlayback(); renderConnection();
    });
    events.addEventListener('engine', event => applyEngine(JSON.parse(event.data)));
    events.addEventListener('owner', event => { if (JSON.parse(event.data).id !== controllerId && ownsPlayback) loseControl(); });
    events.addEventListener('deck', event => { latestDeck = JSON.parse(event.data); if (ownsPlayback) fileDeck.apply(latestDeck); });
    events.addEventListener('offline', event => { offline = JSON.parse(event.data); renderLineup(); renderConnection(); });
    events.addEventListener('offline-done', event => jobFinished(JSON.parse(event.data)));
    events.addEventListener('ping', () => claim()); // Not throttled like timers in a background tab.
    events.onerror = () => { showError('Connection to the Booth service was interrupted. Keep it running, then reload this page.'); };
    applyEngine(engine);
  } catch (error) {
    showError(`Could not connect to the Booth: ${error.message}`);
    $('local-player-notice').hidden = false;
    $('connection-label').textContent = 'Local player needed';
    document.querySelectorAll('main button, .connection-pill').forEach(button => button.disabled = true);
  }
}
init();

// A separate, synthetic scratch. Never send transport commands to either deck.
function scratchVoice(context) {
  const rate = context.sampleRate;
  const grain = context.createBuffer(1, rate, rate);
  const samples = grain.getChannelData(0);
  let phase = 0;
  for (let i = 0; i < rate; i++) {
    const t = i / rate;
    phase += 2 * Math.PI * (145 + 23 * Math.sin(12 * Math.PI * t)) / rate;
    const buzz = Math.tanh(3 * Math.sin(phase + 0.65 * Math.sin(3 * phase)));
    samples[i] = (0.48 * buzz + 0.52 * (Math.random() * 2 - 1)) *
      Math.min(1, i / 200, (rate - i - 1) / 200);
  }
  const source = context.createBufferSource();
  const filter = context.createBiquadFilter();
  const gain = context.createGain();
  source.buffer = grain;
  source.loop = true;
  filter.type = 'bandpass';
  filter.Q.value = 1.6;
  gain.gain.value = 0;
  source.connect(filter).connect(gain).connect(context.destination);
  source.start();
  return {
    move(speed, volume) {
      const now = context.currentTime;
      const amount = Math.min(1, Math.abs(speed) / 10);
      const pitch = (0.32 + 2.35 * amount) * (speed < 0 ? 0.76 : 1);
      source.playbackRate.setTargetAtTime(pitch, now, 0.014);
      filter.frequency.setTargetAtTime(320 + pitch * 850, now, 0.012);
      gain.gain.cancelScheduledValues(now);
      gain.gain.setTargetAtTime(0.46 * Math.sqrt(amount) * volume, now, 0.006);
      // Fade even when the pointer stops moving without being released.
      gain.gain.setTargetAtTime(0, now + 0.035, 0.017);
    },
    stop() {
      const now = context.currentTime;
      gain.gain.cancelScheduledValues(now);
      gain.gain.setTargetAtTime(0, now, 0.008);
      source.stop(now + 0.06);
    },
  };
}

function installVinyl(record) {
  let context, drag, rotation = 0;
  function release(event) {
    if (!drag || (event?.pointerId != null && drag.id !== event.pointerId)) return;
    const { voice, id } = drag;
    drag = null;
    record.style.animationPlayState = '';
    record.classList.remove('scratching');
    if (record.hasPointerCapture(id)) record.releasePointerCapture(id);
    voice?.stop();
  }
  record.addEventListener('pointerdown', event => {
    if (drag || !ownsPlayback || event.button !== 0 || !event.isPrimary) return;
    const box = record.getBoundingClientRect();
    record.setPointerCapture(event.pointerId);
    record.style.animationPlayState = 'paused';
    record.classList.add('scratching');
    drag = { id: event.pointerId, cx: box.left + box.width / 2, cy: box.top + box.height / 2,
      x: event.clientX, y: event.clientY, time: event.timeStamp };
    if (window.AudioContext) {
      context ??= new AudioContext();
      context.resume().catch(() => {});
      drag.voice = scratchVoice(context);
    }
  });
  record.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    if (!ownsPlayback) return release();
    const x = event.clientX - drag.cx, y = event.clientY - drag.cy;
    const px = drag.x - drag.cx, py = drag.y - drag.cy;
    // Follow the shortest arc, with a linear gesture near the spindle.
    const radius = record.offsetWidth / 2;
    const delta = Math.min(Math.hypot(x, y), Math.hypot(px, py)) < radius * 0.25
      ? ((x - px) + (y - py)) / radius
      : Math.atan2(px * y - py * x, px * x + py * y);
    const dt = Math.max(5, Math.min(45, event.timeStamp - drag.time));
    drag.x = event.clientX; drag.y = event.clientY; drag.time = event.timeStamp;
    rotation = (rotation + delta) % (2 * Math.PI);
    record.style.rotate = rotation + 'rad';
    drag.voice?.move(delta * 1000 / dt, Number($('volume').value) / 100);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) record.addEventListener(type, release);
  window.addEventListener('blur', release);
  window.addEventListener('pagehide', release);
}
installVinyl(document.querySelector('.record'));
