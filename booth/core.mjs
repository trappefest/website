export function spotifyUri(value, kind = 'playlist') {
  const text = String(value || '').trim();
  const direct = text.match(new RegExp(`^spotify:${kind}:([A-Za-z0-9]{22})$`));
  if (direct) return direct[0];
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' || url.hostname !== 'open.spotify.com') return null;
    const match = url.pathname.match(new RegExp(`^/(?:intl-[a-z]+/)?${kind}/([A-Za-z0-9]{22})/?$`));
    return match ? `spotify:${kind}:${match[1]}` : null;
  } catch { return null; }
}

export function youtubeSource(value) {
  try {
    const url = new URL(String(value).trim());
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    if (!['youtube.com', 'www.youtube.com', 'music.youtube.com', 'm.youtube.com', 'youtu.be'].includes(url.hostname)) return null;
    const playlist = url.searchParams.get('list');
    if (playlist && /^[A-Za-z0-9_-]{10,100}$/.test(playlist)) return { playlist };
    const video = url.hostname === 'youtu.be' ? url.pathname.slice(1) : url.searchParams.get('v');
    return video && /^[A-Za-z0-9_-]{11}$/.test(video) ? { video } : null;
  } catch { return null; }
}

export function moveSet(sets, id, targetId) {
  const copy = [...sets];
  const from = copy.findIndex(s => s.id === id);
  const to = copy.findIndex(s => s.id === targetId);
  if (from < 0 || to < 0) return copy;
  copy.splice(to, 0, copy.splice(from, 1)[0]);
  return copy;
}

export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '–:––';
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// Imported times describe a duration, never a fixed start or an automatic cue.
function plannedSeconds(title) {
  const match = /^(\d{1,2}):([0-5]\d)\s*[-–—]\s*(\d{1,2}):([0-5]\d)\b/.exec(title || '');
  if (!match || +match[1] > 23 || +match[3] > 23) return null;
  const minutes = (match[3] - match[1]) * 60 + (+match[4] - +match[2]);
  return ((minutes + 1440) % 1440) * 60 || null;
}

export function startEstimates(sets, metadata, engine, now = Date.now()) {
  const result = new Map();
  const current = sets.findIndex(set => set.id === (engine.announcing ? engine.loadingSetId : engine.setId));
  const manual = set => set.source === 'pause' || set.source === 'pending';
  const gap = (engine.breakSeconds || 0) * 1000;
  let at = now, earliest = false;
  const add = seconds => {
    if (Number.isFinite(seconds)) at += seconds * 1000;
    else earliest = true;
  };
  if (current >= 0) {
    // During a hold, project from a manual restart right now.
    if (engine.announcing) {
      at = Math.max(now, engine.introUntil);
      add(metadata[sets[current].id]?.duration || plannedSeconds(sets[current].title));
      if (sets[current + 1] && !manual(sets[current + 1])) at += gap;
    } else if (engine.phase === 'break') at = Math.max(now, engine.breakUntil || now);
    else if (!['finished', 'hold'].includes(engine.phase)) {
      add(engine.setRemaining);
      if (sets[current + 1] && !manual(sets[current + 1])) at += gap;
    }
  }
  for (let i = current + 1; i < sets.length; i++) {
    const set = sets[i];
    const measured = !manual(set) && metadata[set.id]?.duration;
    const seconds = measured || plannedSeconds(set.title);
    if (!manual(set) && set.announce) add(set.introSeconds);
    result.set(set.id, { at, earliest, seconds, planned: !measured && Boolean(seconds) });
    add(seconds);
    if (!manual(set) && sets[i + 1] && !manual(sets[i + 1])) at += gap;
  }
  return result;
}
