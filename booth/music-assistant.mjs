import { readFile, writeFile, rename, chmod } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const issue = message => Object.assign(new Error(message), { status: 502 });
const TRACK = /^[A-Za-z0-9]{22}$/;

// Music Assistant is only used while online, before the festival: it reads each
// Spotify playlist's exact track list so Booth knows the order and where the set
// ends without internet. Nothing plays through it.
export class MusicAssistant {
  constructor({ dataDir, baseUrl = 'http://127.0.0.1:8095', rpc } = {}) {
    this.dataDir = dataDir; this.baseUrl = baseUrl; this.rpcOverride = rpc;
    this.pendingAuth = new Map();
    this.state = { configured: Boolean(rpc), connected: Boolean(rpc) };
  }
  async init() {
    try { this.accessToken = JSON.parse(await readFile(path.join(this.dataDir, 'music-assistant.json'), 'utf8')).accessToken; }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (this.accessToken) this.state.configured = true;
  }
  async rpc(command, args = {}, credential = this.accessToken) {
    if (this.rpcOverride) return this.rpcOverride(command, args);
    if (!credential) throw issue('Connect Music Assistant in Prepare offline first.');
    let response;
    try {
      response = await fetch(`${this.baseUrl}/api`, { method: 'POST', signal: AbortSignal.timeout(90000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
        body: JSON.stringify({ message_id: randomBytes(8).toString('hex'), command, args }) });
    } catch {
      if (credential === this.accessToken) this.state.connected = false;
      throw issue('Music Assistant is not running. Start it (bash music-assistant-trial/start.sh) to read Spotify playlists.');
    }
    if (response.status === 401 || response.status === 403) { this.state.connected = false; throw issue('Music Assistant needs a new connection. Use Connect Music Assistant.'); }
    if (!response.ok) throw issue(`Music Assistant could not complete ${command.split('/').at(-1)}. Check the playlist and retry.`);
    this.state.connected = true;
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
    this.state = { configured: true, connected: true };
  }
  // The set's tracks in playlist order, cut at its marked final track.
  async playlistTracks(set) {
    const id = set.url.split(':').at(-1);
    const playlist = await this.rpc('music/item_by_uri', { uri: `spotify://playlist/${id}` });
    const items = await this.rpc('music/playlists/playlist_tracks', { item_id: playlist.item_id, provider_instance_id_or_domain: playlist.provider, force_refresh: true });
    let tracks = (items || []).map((item, i) => {
      const spotifyId = item.provider_mappings?.find(m => m.provider_domain === 'spotify')?.item_id || item.item_id;
      const name = item.name || `Track ${i + 1}`;
      if (!TRACK.test(String(spotifyId))) return { name, duration: 0, available: false, reason: 'not a Spotify track (a local file or podcast)' };
      if (item.available === false || !item.duration) return { id: spotifyId, name, duration: item.duration || 0, available: false, reason: 'unavailable on Spotify' };
      return { id: spotifyId, name, duration: item.duration, available: true };
    });
    if (set.finalTrack) {
      const final = tracks.findIndex(t => t.id === set.finalTrack.split(':').at(-1));
      if (final < 0) throw issue('The marked final Spotify track is not in this playlist. Edit the set.');
      tracks = tracks.slice(0, final + 1);
    }
    if (!tracks.length) throw issue('This Spotify playlist is empty.');
    return tracks;
  }
}
