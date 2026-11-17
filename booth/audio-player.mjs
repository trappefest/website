import { SendspinPlayer } from './sendspin.mjs';

export class BoothAudio {
  constructor(owner, onError) {
    this.onError = onError;
    const audioUrl = new URL('api/engine/audio', new URL('./', import.meta.url));
    audioUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    audioUrl.searchParams.set('owner', owner);
    this.player = new SendspinPlayer({
      url: audioUrl.href,
      // MA 2.10 identifies browser players using this documented-in-source
      // device-info heuristic. A custom product name creates a protocol wrapper.
      clientName: 'The Booth', productName: 'Web Browser', manufacturer: 'La Trappe', softwareVersion: '0.2.0',
      storage: { getItem: key => localStorage.getItem(`booth-browser:${key}`),
        setItem: (key, value) => localStorage.setItem(`booth-browser:${key}`, value) },
      codecs: ['opus', 'flac', 'pcm'],
      reconnect: { maxAttempts: 0 },
      onStateChange: state => {
        if (state.playerState === 'error') onError('The browser could not decode this audio. Retry this set or choose another DJ.');
      },
    });
  }
  async enable(volume) {
    // Must be the first awaited operation in the user's click handler.
    await this.player.unlock();
    this.player.setVolume(volume); this.player.setMuted(false);
    if (!this.player.isConnected) await this.player.connect();
    return this.player.clientId;
  }
  setVolume(value) { this.player.setVolume(value); }
  disconnect() { this.player.disconnect(); }
}
