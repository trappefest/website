import { spotifyUri, youtubeSource, moveSet, formatTime } from './core.mjs';
import { BoothAudio } from './audio-player.mjs';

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
let completed = new Set(), toastTimer, heartbeat, boothAudio, cancelling = false, skipsSeenUntil = 0;
const controllerId = crypto.randomUUID();
const activeSet = () => lineup.sets.find(s => s.id === activeId);
const autoAdvance = () => $('auto-advance').checked;
$('auto-advance').checked = localStorage.getItem('booth-auto') !== 'false';
$('auto-advance').onchange = async () => {
  localStorage.setItem('booth-auto', String(autoAdvance()));
  if (ownsPlayback && activeId) try { await command('auto', autoAdvance()); } catch (error) { showError(error.message); }
};
function showError(message) {
  $('error-text').textContent = message;
  $('error').hidden = false;
}
function toast(message) {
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
async function saveLineup(sets) {
  try {
    lineup = await api('/api/lineup', { method: 'PUT', body: JSON.stringify({ revision: lineup.revision, sets }) });
    renderLineup(); renderPlayback();
  } catch (error) {
    const data = await api('/api/bootstrap'); lineup = data.lineup; renderLineup();
    throw error;
  }
}

let lineupRenderKey;
function renderLineup() {
  const key = JSON.stringify([lineup.revision, activeId, playing, busy, [...completed], engine.connected, engine.preparation, engine.loadingSetId, engine.skipped?.length]);
  if (key === lineupRenderKey) return;
  lineupRenderKey = key;
  $('set-count').textContent = String(lineup.sets.length).padStart(2, '0');
  $('lineup-summary').textContent = lineup.sets.length ? `${lineup.sets.length} DJ ${lineup.sets.length === 1 ? 'set' : 'sets'} · Your night, in order.` : 'A little planning. A lot more dancing.';
  $('empty-lineup').hidden = lineup.sets.length > 0;
  $('add-another').hidden = !lineup.sets.length;
  $('sets').innerHTML = lineup.sets.map((set, i) => {
    const active = set.id === activeId;
    const preparation = engine.preparation?.find(item => item.setId === set.id && item.sourceKey === JSON.stringify([set.source, set.url, set.file, set.finalTrack]));
    const ready = engine.connected && !preparation?.error;
    const source = { spotify: 'Spotify', youtube: 'YouTube', file: 'Audio file', soundcheck: 'Sound check' }[set.source];
    const skips = engine.skipped?.filter(skip => skip.setId === set.id).length || 0;
    const missing = preparation?.unavailable?.length || 0;
    const extras = `${missing ? ` · ${missing} UNAVAILABLE` : ''}${skips ? ` · ${skips} SKIPPED` : ''}`;
    return `<article class="set-row${active ? ' active' : ''}" draggable="true" data-id="${set.id}">
      <span class="grip" aria-hidden="true">⠿</span><span class="set-number">${String(i + 1).padStart(2, '0')}</span>
      <div class="set-copy"><div class="set-title-line"><span class="set-dj">${esc(set.dj)}</span>${active ? '<span class="playing-tag"><i></i> ON THE DECKS</span>' : ''}</div><p class="set-subtitle">${esc(set.title || set.filename || 'A little bit of everything.')}</p><span class="source-badge"><i class="source-dot ${set.source}"></i>${source}</span><span class="set-readiness">${set.id === engine.loadingSetId ? 'GETTING READY…' : completed.has(set.id) ? 'PLAYED' : preparation?.error ? 'NEEDS ATTENTION' : preparation?.count ? `${preparation.count} ${preparation.count === 1 ? 'TRACK' : 'TRACKS'}` : ready ? 'READY TO CHECK' : 'CONNECT PLAYER'}${extras}</span></div>
      <div class="set-actions"><div class="row-move"><button data-action="up" aria-label="Move ${esc(set.dj)} up" ${i === 0 ? 'disabled' : ''}>↑</button><button data-action="down" aria-label="Move ${esc(set.dj)} down" ${i === lineup.sets.length - 1 ? 'disabled' : ''}>↓</button></div><button class="row-edit" data-action="edit" aria-label="Edit ${esc(set.dj)}" title="${active ? 'Finish this set before editing' : 'Edit set'}" ${active ? 'disabled' : ''}>⋯</button><button class="row-play" data-action="play" aria-label="${active && playing ? 'Pause' : 'Play'} ${esc(set.dj)}" ${busy ? 'disabled' : ''}>${icon(active && playing ? 'pause' : 'play')}</button></div></article>`;
  }).join('');
}

function renderPlayback() {
  const set = activeSet();
  const index = lineup.sets.findIndex(s => s.id === activeId);
  const next = set ? lineup.sets[index + 1] : lineup.sets[0];
  document.querySelector('.deck').classList.toggle('is-playing', playing);
  const loadingSet = lineup.sets.find(s => s.id === engine.loadingSetId);
  $('deck-status').textContent = loadingSet ? `GETTING ${loadingSet.dj.toUpperCase()} READY` : busy || engine.phase === 'loading' ? 'GETTING THE MUSIC READY' : set ? playing ? 'LIVE FROM THE BOOTH' : engine.phase === 'finished' ? 'SET FINISHED' : engine.phase === 'stopped' ? 'STOPPED · PLAY TO RESTART THIS SET' : 'TAKING A BREATHER' : 'READY WHEN YOU ARE';
  $('source-label').textContent = set ? ({spotify:'SPOTIFY',youtube:'YOUTUBE',file:'LOCAL AUDIO',soundcheck:'SOUND CHECK'})[set.source] : 'THE BOOTH / 01';
  $('now-dj').textContent = set ? set.dj : 'Your night. Your lineup.';
  $('now-title').textContent = set ? set.title || set.filename || 'Good music, good company.' : 'Add the first DJ to get things rolling.';
  $('track-meta').hidden = !['spotify', 'youtube'].includes(set?.source) || !engine.trackName;
  $('track-name').textContent = set ? `${engine.trackName}${engine.trackCount > 1 ? ` · ${engine.trackIndex + 1} / ${engine.trackCount}` : ''}` : '';
  $('spotify-cover').hidden = true;
  // While a DJ set loads, the main button cancels it — even during this page's own request.
  $('play-pause').innerHTML = icon(loadingSet ? 'stop' : playing ? 'pause' : 'play');
  $('play-pause').setAttribute('aria-label', loadingSet ? `Cancel loading ${loadingSet.dj}` : playing ? 'Pause' : 'Play');
  $('play-pause').title = loadingSet ? 'Cancel loading' : '';
  $('play-pause').disabled = loadingSet ? !ownsPlayback || cancelling : busy || !ownsPlayback || (!set && !lineup.sets.length);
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
  engine = value; activeId = engine.setId; playing = engine.phase === 'playing';
  completed = new Set(engine.completed || []);
  if (engine.error) showError(engine.error);
  showSkips();
  if (engine.phase === 'error') boothAudio?.disconnect();
  updateProgress(engine.position || 0, engine.duration || 0);
  renderLineup(); renderPlayback(); renderConnection();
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
async function claim(takeover = false) {
  try {
    await api('/api/lease', { method: 'POST', body: JSON.stringify({ id: controllerId, takeover }) });
    ownsPlayback = true;
  } catch { loseControl(); }
  $('observer').hidden = ownsPlayback;
}
function loseControl() {
  ownsPlayback = false; boothAudio?.disconnect(); $('observer').hidden = false; renderPlayback();
}
window.addEventListener('pagehide', () => {
  clearInterval(heartbeat); boothAudio?.disconnect();
  if (ownsPlayback && token) fetch(endpoint('/api/release'), { method: 'POST', keepalive: true,
    headers: { 'X-Booth-Token': token, 'X-Booth-Owner': controllerId } }).catch(() => {});
});
$('take-control').onclick = async () => { await claim(true); if (ownsPlayback) toast('You have the decks. Click Play to enable this page’s audio.'); };
function renderConnection() {
  const ready = engine.connected;
  $('connection-button').classList.toggle('ready', ready);
  $('connection-label').textContent = ready ? 'Player connected' : 'Playback setup';
  $('spotify-status').textContent = ready ? 'All your sets. One player.' : 'Connect the Booth player.';
  $('spotify-description').textContent = ready ? 'Spotify, YouTube and your mixes, through Music Assistant.' : 'One connection for the whole lineup.';
  $('setup-state').textContent = ready ? 'Music Assistant connected. Audio plays on this Booth page.' : 'Connect to your local Music Assistant account.';
  document.querySelector('.setup-state').classList.toggle('ready', ready);
  $('setup-spotify').innerHTML = ready ? 'Settings ↗' : 'Set up ↗';
  $('check-lineup').disabled = !ready || busy || !ownsPlayback;
}
async function enableAudio() {
  boothAudio ||= new BoothAudio(controllerId, showError);
  return boothAudio.enable(Number($('volume').value));
}
async function startSet(id) {
  if (busy) return;
  if (!ownsPlayback) return showError('This tab is in view-only mode. Use Take control first.');
  if (!engine.connected) return $('spotify-dialog').showModal();
  // Audio unlock runs directly in the click, before network requests.
  const enabling = enableAudio();
  busy = true; $('error').hidden = true; renderPlayback(); renderLineup();
  try {
    const playerId = await enabling;
    applyEngine(await api('/api/engine/start', { method: 'POST', body: JSON.stringify({ setId: id, playerId, autoAdvance: autoAdvance() }) }));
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
  if (!activeSet() || ['error', 'finished', 'stopped'].includes(engine.phase)) return startSet(engine.failedSetId || activeId || lineup.sets[0]?.id);
  const enabling = playing ? null : enableAudio();
  await runCommand(playing ? 'pause' : 'resume', undefined, enabling);
}
async function runCommand(name, value, enabling) {
  if (busy || !ownsPlayback) return;
  busy = true; $('error').hidden = true; renderPlayback(); renderLineup();
  try { if (enabling) await enabling; applyEngine(await command(name, value)); }
  catch (error) { reportFailure(error); }
  finally { busy = false; renderPlayback(); renderLineup(); }
}
async function changeSet(direction) {
  if (busy || !ownsPlayback) return;
  const enabling = enableAudio();
  await runCommand(direction > 0 ? 'set-next' : 'set-previous', undefined, enabling);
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
$('volume').value = localStorage.getItem('booth-volume') || '14';
$('volume-value').textContent = `${$('volume').value}%`;
$('volume').oninput = () => {
  $('volume-value').textContent = `${$('volume').value}%`;
  localStorage.setItem('booth-volume', $('volume').value);
  if (ownsPlayback) boothAudio?.setVolume(Number($('volume').value));
};
$('soundcheck').onclick = async () => {
  try { await saveLineup([...lineup.sets, { id: crypto.randomUUID(), dj: 'Sound check', title: 'Four seconds. A gentle little beat.', source: 'soundcheck' }]); toast('Sound check added.'); }
  catch (error) { showError(error.message); }
};
function sourceChanged() {
  const source = document.querySelector('input[name=source]:checked').value;
  $('link-field').hidden = source === 'file'; $('file-field').hidden = source !== 'file';
  $('spotify-options').hidden = true;
  $('url-input').required = source !== 'file';
  $('url-input').placeholder = source === 'spotify' ? 'Paste a Spotify playlist link' : 'Paste a YouTube or YouTube Music link';
  $('link-help').textContent = source === 'spotify' ? 'Use a playlist the host’s Spotify account can access.' : 'Public playlists and individual videos. Unavailable items need fixing before the set can play.';
}
function openSetForm(id) {
  const set = lineup.sets.find(s => s.id === id);
  $('set-form').reset(); $('edit-id').value = id || ''; $('form-error').hidden = true;
  $('spotify-options').open = false;
  $('file-label').textContent = set?.filename || 'Choose your mix';
  $('dj-input').value = set?.dj || ''; $('title-input').value = set?.title || '';
  $('url-input').value = set?.url || ''; $('final-track-input').value = set?.finalTrack || '';
  document.querySelector(`input[name=source][value="${set?.source === 'soundcheck' ? 'file' : set?.source || 'spotify'}"]`).checked = true;
  $('form-title').textContent = set ? 'Fine-tune the set.' : 'Who’s on next?';
  $('save-set').innerHTML = set ? 'Save changes <span>→</span>' : 'Add to the lineup <span>→</span>';
  $('delete-set')?.remove();
  if (set) {
    const remove = document.createElement('button'); remove.id = 'delete-set'; remove.type = 'button'; remove.className = 'text-button'; remove.textContent = 'Remove this set';
    remove.onclick = async () => { try { await saveLineup(lineup.sets.filter(s => s.id !== id)); $('set-dialog').close(); } catch (error) { $('form-error').textContent = error.message; $('form-error').hidden = false; } };
    $('set-form').append(remove);
  }
  sourceChanged(); $('set-dialog').showModal();
}
for (const id of ['add-set', 'first-set', 'add-another']) $(id).onclick = () => openSetForm();
for (const button of document.querySelectorAll('[data-close]')) button.onclick = () => $(button.dataset.close).close();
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
    if (!set.dj) throw new Error('Give this DJ a name.');
    if (source === 'spotify') {
      set.url = spotifyUri($('url-input').value);
      set.finalTrack = $('final-track-input').value.trim() ? spotifyUri($('final-track-input').value, 'track') : '';
      if (!set.url) throw new Error('Paste a Spotify playlist link, rather than a track or album.');
      if ($('final-track-input').value.trim() && !set.finalTrack) throw new Error('The final-track link must point to a Spotify track.');
    } else if (source === 'youtube') {
      set.url = $('url-input').value.trim();
      if (!youtubeSource(set.url)) throw new Error('Paste a valid YouTube or YouTube Music playlist/video link.');
    } else {
      const file = $('file-input').files[0];
      if (file) {
        if (file.size > 1024 ** 3) throw new Error('Choose a file smaller than 1 GB.');
        button.textContent = 'Saving audio to this laptop…';
        Object.assign(set, await api('/api/audio', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) }, body: file }));
      } else if (existing?.source === 'file') { set.file = existing.file; set.filename = existing.filename; }
      else if (existing?.source === 'soundcheck') set.source = 'soundcheck';
      else throw new Error('Choose an audio file first.');
    }
    await saveLineup(existing ? lineup.sets.map(s => s.id === id ? set : s) : [...lineup.sets, set]);
    $('set-dialog').close(); toast(existing ? 'Set updated.' : `${set.dj} is on the lineup.`);
  } catch (error) { $('form-error').textContent = error.message; $('form-error').hidden = false; }
  finally { button.disabled = false; button.innerHTML = existing ? 'Save changes <span>→</span>' : 'Add to the lineup <span>→</span>'; }
};

$('sets').onclick = async event => {
  const button = event.target.closest('button[data-action]'); const row = button?.closest('[data-id]');
  if (!row) return;
  const id = row.dataset.id;
  try {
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


for (const id of ['setup-spotify', 'connection-button']) $(id).onclick = () => $('spotify-dialog').showModal();
$('connect-engine').onclick = async () => {
  try {
    const data = await api('/api/engine/connect', { method: 'POST', body: '{}' });
    location.assign(data.url);
  } catch (error) { showError(error.message); }
};
$('check-lineup').onclick = async () => {
  busy = true; $('check-lineup').textContent = 'Checking the lineup…'; renderConnection();
  try {
    const result = await api('/api/engine/prepare', { method: 'POST', body: '{}' });
    const dj = item => lineup.sets.find(set => set.id === item.setId)?.dj;
    const failed = result.sets.filter(set => set.error);
    const missing = result.sets.filter(set => set.unavailable?.length);
    if (failed.length) showError(failed.map(item => `${dj(item)}: ${item.error}`).join(' '));
    if (missing.length) {
      $('skip-text').textContent = `Some tracks are unavailable and will be skipped: ${missing.map(item => `${dj(item)} (${item.unavailable.map(u => `“${u.name}”`).join(', ')})`).join('; ')}. Ask the DJ for a replacement if it matters.`;
      $('skip-notice').hidden = false;
    }
    if (!failed.length && !missing.length) toast('Playlist contents checked. Play each source for a full sound check.');
  } catch (error) { showError(error.message); }
  finally { busy = false; $('check-lineup').textContent = 'Check lineup'; renderConnection(); }
};
document.addEventListener('keydown', event => {
  // Space never cancels a load by accident; that takes a deliberate click.
  if (event.code !== 'Space' || engine.loadingSetId || event.target.matches('input,textarea,button,summary,a') || document.querySelector('dialog[open]')) return;
  event.preventDefault(); togglePlayback();
});
async function init() {
  try {
    const bootstrap = await api('/api/bootstrap'); token = bootstrap.token; lineup = bootstrap.lineup; engine = bootstrap.engine || {};
    skipsSeenUntil = engine.skipped?.at(-1)?.at || 0; // Earlier skips stay counted on each row, without a fresh notice.
    await claim(); heartbeat = setInterval(() => claim(), 4000);
    const events = new EventSource(endpoint('/api/events'));
    events.addEventListener('lineup', event => { lineup = JSON.parse(event.data); renderLineup(); renderPlayback(); });
    events.addEventListener('engine', event => applyEngine(JSON.parse(event.data)));
    events.addEventListener('owner', event => { if (JSON.parse(event.data).id !== controllerId && ownsPlayback) loseControl(); });
    events.onerror = () => { boothAudio?.disconnect(); showError('Connection to the Booth service was interrupted. Keep it running, then click Play to reconnect.'); };
    applyEngine(engine);
  } catch (error) {
    showError(`Could not connect to the Booth: ${error.message}`);
    $('local-player-notice').hidden = false;
    $('connection-label').textContent = 'Local player needed';
    document.querySelectorAll('main button, .connection-pill').forEach(button => button.disabled = true);
  }
}
init();
