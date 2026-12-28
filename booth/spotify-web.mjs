// Online only: starts Spotify sets through Spotify's servers (the Web API), the
// way a phone does with "Connect to a device". The Spotify app on this Mac then
// plays without coming to the front. Offline, or if anything here fails, Booth
// starts the set through the app itself instead (see SpotifyApp.play).
import { readFile, writeFile, rename, chmod, unlink } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';

const issue = message => Object.assign(new Error(message), { status: 502 });
const base64url = buffer => buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const SCOPES = 'user-read-playback-state user-modify-playback-state';
const computerName = () => new Promise(resolve => execFile('scutil', ['--get', 'ComputerName'], { timeout: 3000 }, (error, out) => resolve(error ? '' : String(out).trim())));

export class SpotifyWeb {
  constructor({ dataDir, fetch: fetchImpl = fetch, name = computerName, openApp = () => new Promise(resolve => execFile('open', ['-g', '-a', 'Spotify'], () => resolve())) }) {
    this.file = path.join(dataDir, 'spotify.json');
    this.fetch = fetchImpl; this.name = name; this.openApp = openApp;
    this.saved = {}; this.pending = new Map(); this.access = null; this._lastError = null; this.onChange = () => {};
  }
  get lastError() { return this._lastError; }
  set lastError(value) { if (value !== this._lastError) { this._lastError = value; this.onChange(); } }
  async init() {
    try { this.saved = JSON.parse(await readFile(this.file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  get state() { return { connected: Boolean(this.saved.refreshToken), clientId: this.saved.clientId || '', lastError: this.lastError }; }
  async save() {
    await writeFile(`${this.file}.tmp`, JSON.stringify(this.saved), { mode: 0o600 });
    await chmod(`${this.file}.tmp`, 0o600); await rename(`${this.file}.tmp`, this.file);
  }
  // Authorization code with PKCE: no client secret is needed or stored.
  beginConnection(clientId, redirectUri) {
    if (!/^[0-9a-f]{32}$/i.test(String(clientId || '').trim())) throw issue('Paste the Client ID from your Spotify developer app (32 letters and numbers).');
    const verifier = base64url(randomBytes(64)), state = base64url(randomBytes(24));
    this.pending.clear();
    this.pending.set(state, { verifier, clientId: clientId.trim(), redirectUri, expires: Date.now() + 600000 });
    const url = new URL('https://accounts.spotify.com/authorize');
    url.search = new URLSearchParams({ response_type: 'code', client_id: clientId.trim(), redirect_uri: redirectUri, scope: SCOPES, state,
      code_challenge_method: 'S256', code_challenge: base64url(createHash('sha256').update(verifier).digest()) });
    return url.href;
  }
  async finishConnection(state, code, error) {
    const pending = this.pending.get(state); this.pending.delete(state);
    if (error) throw issue(error === 'access_denied' ? 'Spotify access was not allowed. Try Connect Spotify again.' : `Spotify refused the connection (${error}).`);
    if (!pending || pending.expires < Date.now() || typeof code !== 'string' || !code) throw issue('The Spotify connection expired. Try Connect Spotify again.');
    const tokens = await this.token({ grant_type: 'authorization_code', code, redirect_uri: pending.redirectUri, client_id: pending.clientId, code_verifier: pending.verifier });
    this.saved = { clientId: pending.clientId, refreshToken: tokens.refresh_token };
    this.lastError = null;
    await this.save(); this.onChange();
  }
  async disconnect() {
    this.saved = {}; this.access = null; this.lastError = null;
    await unlink(this.file).catch(() => {}); this.onChange();
  }
  async token(form) {
    let response;
    try {
      response = await this.fetch('https://accounts.spotify.com/api/token', { method: 'POST', signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
    } catch { throw issue('Spotify could not be reached.'); }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) throw issue(data.error === 'invalid_grant' ? 'The Spotify connection expired. Connect Spotify again.' : 'Spotify refused the login.');
    this.access = { token: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000 - 60000 };
    return data;
  }
  async accessToken() {
    if (this.access && this.access.expires > Date.now()) return this.access.token;
    if (!this.saved.refreshToken) throw issue('Spotify is not connected.');
    const data = await this.token({ grant_type: 'refresh_token', refresh_token: this.saved.refreshToken, client_id: this.saved.clientId });
    if (data.refresh_token && data.refresh_token !== this.saved.refreshToken) { this.saved.refreshToken = data.refresh_token; await this.save(); }
    return this.access.token;
  }
  async api(method, route, body, retried = false) {
    let response;
    try {
      response = await this.fetch(`https://api.spotify.com/v1${route}`, { method, signal: AbortSignal.timeout(5000),
        headers: { Authorization: `Bearer ${await this.accessToken()}`, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body) });
    } catch (error) { throw error.status ? error : issue('Spotify could not be reached.'); }
    if (response.status === 401 && !retried) { this.access = null; return this.api(method, route, body, true); }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw Object.assign(issue(data.error?.message || `Spotify answered ${response.status}.`), { code: response.status });
    }
    return response.status === 204 ? null : response.json().catch(() => null);
  }
  // Read metadata only. Never replace a complete saved order with a partial page.
  async playlistTracks(set) {
    const id = set.url.split(':').at(-1);
    if (!/^[a-zA-Z0-9]{22}$/.test(id)) throw issue('Invalid playlist.');
    const tracks = [];
    let total;
    do {
      const page = await this.api('GET', `/playlists/${id}/items?limit=50&offset=${tracks.length}`);
      if (!page?.items?.length || page.offset !== tracks.length || !Number.isInteger(page.total)
        || (total !== undefined && total !== page.total)) throw issue('Playlist incomplete or changed. Try again.');
      total = page.total;
      for (const row of page.items) {
        const t = row.item ?? row.track;
        if (!t || row.is_local || t.type !== 'track' || !/^[a-zA-Z0-9]{22}$/.test(t.id) || !t.duration_ms)
          throw issue('Spotify could not identify every track. Check the playlist.');
        const available = t.is_playable !== false;
        tracks.push({ id: t.id, name: t.name, duration: Math.round(t.duration_ms / 1000), available,
          ...(!available && { reason: 'unavailable on Spotify' }) });
      }
    } while (tracks.length < total);
    if (tracks.length !== total) throw issue('Playlist length changed. Try again.');
    if (!set.finalTrack) return tracks;
    const end = tracks.findIndex(t => t.id === set.finalTrack.split(':').at(-1));
    if (end < 0) throw issue('The marked final track is missing.');
    return tracks.slice(0, end + 1);
  }
  // The Spotify app on this Mac, as Spotify's servers see it: only a computer
  // with exactly this Mac's name counts, so a set never starts on another
  // computer signed in to the same account. If two share the name, Booth cannot
  // tell them apart and starts the set through the app instead.
  async device() {
    const name = await this.name();
    if (!name) throw issue('Booth could not read this Mac’s name.');
    for (let attempt = 0; attempt < 12; attempt++) {
      const { devices = [] } = await this.api('GET', '/me/player/devices') || {};
      const matches = devices.filter(d => d.type === 'Computer' && !d.is_restricted && d.name === name);
      if (matches.length > 1) throw issue(`More than one computer on this Spotify account is called “${name}”. Give this Mac its own name in System Settings → General → About.`);
      if (matches.length === 1) return matches[0].id;
      if (attempt === 0) await this.openApp(); // Not running yet: start it in the background.
      await new Promise(resolve => setTimeout(resolve, 800));
    }
    throw issue(`Spotify’s servers cannot see the Spotify app on this Mac (“${name}”). Check that it is open and signed in.`);
  }
  async play({ context, trackId, position = 0 }) {
    try {
      const device = await this.device();
      const body = { context_uri: context, offset: { uri: `spotify:track:${trackId}` }, position_ms: Math.round(position * 1000) };
      try { await this.api('PUT', `/me/player/play?device_id=${encodeURIComponent(device)}`, body); }
      catch (error) {
        if (error.code !== 404) throw error;
        // Some devices must be made active first.
        await this.api('PUT', '/me/player', { device_ids: [device], play: false });
        await this.api('PUT', `/me/player/play?device_id=${encodeURIComponent(device)}`, body);
      }
      this.lastError = null;
    } catch (error) { this.lastError = error.message; throw error; }
  }
}
