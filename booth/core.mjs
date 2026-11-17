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
