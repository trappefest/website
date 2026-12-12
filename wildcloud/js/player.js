(function () {
  'use strict';

  var audio = document.getElementById('player');
  var tracks = Array.prototype.slice.call(document.querySelectorAll('.track[data-src]'));
  var toggle = document.getElementById('toggle-play');
  var previous = document.getElementById('previous');
  var next = document.getElementById('next');
  var seek = document.getElementById('seek');
  var release = document.getElementById('current-release');
  var title = document.getElementById('current-title');
  var elapsed = document.getElementById('elapsed');
  var duration = document.getElementById('duration');
  var status = document.getElementById('player-status');
  var current = tracks[0];

  if (!current) return;

  function fmt(seconds) {
    if (!isFinite(seconds)) return '–';
    var minutes = Math.floor(seconds / 60);
    var remainder = Math.floor(seconds % 60);
    return minutes + ':' + (remainder < 10 ? '0' : '') + remainder;
  }

  function trackName(track) {
    return track.querySelector('.title').textContent;
  }

  function setState() {
    var playing = !audio.paused && !audio.ended && !audio.error;
    tracks.forEach(function (track) {
      var isCurrent = track === current;
      track.classList.toggle('is-current', isCurrent);
      track.classList.toggle('is-playing', isCurrent && playing);
      track.querySelector('.play').setAttribute('aria-label',
        (isCurrent && playing ? 'Pause ' : 'Play ') + trackName(track));
    });
    release.textContent = current.dataset.release;
    title.textContent = trackName(current);
    toggle.classList.toggle('is-playing', playing);
    toggle.setAttribute('aria-label', (playing ? 'Pause ' : 'Play ') + trackName(current));
    seek.setAttribute('aria-label', 'Seek within ' + trackName(current));
    previous.disabled = tracks.indexOf(current) === 0;
    next.disabled = tracks.indexOf(current) === tracks.length - 1;
  }

  function updateProgress() {
    var loaded = audio.readyState >= 1 && isFinite(audio.duration) && audio.duration > 0;
    var total = loaded ? audio.duration : Number(current.dataset.duration);
    var position = loaded ? audio.currentTime : 0;
    seek.disabled = !loaded;
    seek.max = total;
    seek.value = position;
    seek.style.setProperty('--progress', (position / total * 100) + '%');
    seek.setAttribute('aria-valuetext', fmt(position) + ' of ' + fmt(total));
    elapsed.textContent = fmt(position);
    duration.textContent = fmt(total);
    current.querySelector('.fill').style.width = (position / total * 100) + '%';
  }

  function play(track) {
    if (!track) return;
    status.textContent = '';
    if (current !== track || !audio.getAttribute('src') || audio.error) {
      current.querySelector('.fill').style.width = '0';
      current = track;
      audio.src = track.dataset.src;
      updateProgress();
      setState();
    }
    // A track switch can interrupt an earlier play request. Only report failures
    // for the selected source, and keep the controls available for retrying.
    var source = audio.src;
    audio.play().catch(function (error) {
      if (audio.src !== source || error.name === 'AbortError') return;
      status.textContent = error.name === 'NotAllowedError'
        ? 'Press play to continue listening.'
        : 'This track could not be played. Please try again.';
      setState();
    });
  }

  function togglePlayback() {
    if (!audio.paused) audio.pause();
    else play(current);
  }

  tracks.forEach(function (track) {
    track.querySelector('.play').addEventListener('click', function () {
      if (current === track) togglePlayback();
      else play(track);
    });
  });

  toggle.addEventListener('click', togglePlayback);
  previous.addEventListener('click', function () {
    play(tracks[tracks.indexOf(current) - 1]);
  });
  next.addEventListener('click', function () {
    play(tracks[tracks.indexOf(current) + 1]);
  });
  seek.addEventListener('input', function () {
    if (!seek.disabled) {
      audio.currentTime = Number(seek.value);
      updateProgress();
    }
  });

  audio.addEventListener('play', setState);
  audio.addEventListener('pause', setState);
  audio.addEventListener('playing', function () { status.textContent = ''; });
  audio.addEventListener('waiting', function () { status.textContent = 'Loading…'; });
  audio.addEventListener('loadedmetadata', updateProgress);
  audio.addEventListener('durationchange', updateProgress);
  audio.addEventListener('timeupdate', updateProgress);
  audio.addEventListener('error', function () {
    status.textContent = 'This track could not be loaded. Please try again.';
    setState();
  });
  audio.addEventListener('ended', function () {
    var following = tracks[tracks.indexOf(current) + 1];
    if (following) play(following);
    else setState();
  });

  setState();
  updateProgress();
})();
