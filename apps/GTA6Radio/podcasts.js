'use strict';

(() => {
  const catalog = [
    ['Drunk Kings', [
      ['#402 – Family', '1d31b0000', 332.86],
      ['#403 – The Real Dimez', '1d154d000', 703.82],
      ['#404 – DWNPLY', '1d20da000', 609.2],
      ['#405 – Wax', '1d2ad9000', 417.48],
      ['#406 – Stevie J', '1d3727000', 346.95]
    ]],
    ['Vice City: True Stories', [
      ['#047 – Camila Fuentes', '1dd25b000', 846.43],
      ['#048 – The Last Frontier', '1de03e000', 612.36]
    ]],
    ['Final Act with Reagan Carter', [
      ['I Was In a Titty Bar', '1d3cda000', 797.81],
      ['Juggling with Dog Turds', '1d49f2000', 652.75],
      ['Sucked Into a Girl-Pool', '1d54a8000', 758.05],
      ['Meltdown', '1d6118000', 850.09]
    ]],
    ['The Safe Trap', [
      ['#021 – Countdown to Lockdown', '1dafac000', 527.77],
      ['#022 – The Alchemist', '1db856000', 864.04],
      ['#023 – Too Late Now', '1dc684000', 721.22]
    ]],
    ['Fuck, Marry, Murder', [
      ['Eddie Low', '1d6f0c000', 665.66],
      ['Russo Assassination', '1d79f8000', 734.98],
      ['Fatal Incursion', '1d8608000', 640.18],
      ['Brenda Strokes', '1d908a000', 623.02],
      ['Bohan Beach Killer', '1d9ac4000', 642.35],
      ['Crime Couples', '1da54f000', 631.22]
    ]]
  ].flatMap(([show, episodes]) => episodes.map(([title, key, duration]) => ({ show, title, key, duration })));

  const radio = window.radioDeck;
  const radioPanel = document.getElementById('radio-deck');
  const podcastPanel = document.getElementById('podcast-deck');
  const showRadio = document.getElementById('show-radio');
  const showPodcasts = document.getElementById('show-podcasts');
  const ui = Object.fromEntries([
    'controls', 'directory', 'status', 'show', 'title', 'position', 'time', 'volume',
    'back', 'forward', 'play', 'quieter', 'louder'
  ].map(key => [key, document.getElementById('podcast-' + key)]));
  const episodeButtons = [];
  const audio = new Audio();
  audio.preload = 'none';
  const session = navigator.mediaSession;
  const mediaBase = 'https://leonidapedia.wiki/media/radio/unassigned/';
  const storageKey = 'gta6-radio-podcast-position';
  let bookmark;
  try { bookmark = JSON.parse(localStorage.getItem(storageKey)); } catch {}
  // Bookmarks saved by earlier versions hold only the latest episode.
  const positions = { ...bookmark?.positions };
  if (bookmark?.key && !(bookmark.key in positions)) positions[bookmark.key] = bookmark.position;
  // Stopping this close to the end counts as finished, so the episode starts over next time.
  const finishedMargin = 1;
  const saveInterval = 5;
  // How long to wait for sound before asking for the stream again. A connection that is still delivering data
  // gets longer, because starting over would throw away what it has loaded.
  const signalTimeouts = [5000, 10000, 20000, 30000];
  const slowSignalFactor = 3;
  const signalQuietTime = 1500;
  let index = Math.max(0, catalog.findIndex(episode => episode.key === bookmark?.key));
  let pendingPosition = savedPosition(catalog[index]);
  let lastSaved = pendingPosition;
  let podcastSelected = false;
  let wantsPlayback = false;
  let resumeOnReturn = false;
  let playRequest = 0;
  let currentButton;
  let queuedSeek;
  let seekTimer;
  let failures = 0;
  let retryAt;
  let progressAt = 0;
  let dataAt = 0;
  let lastPosition = 0;

  function savedPosition(episode) {
    const value = positions[episode.key];
    return Number.isFinite(value) && value > 0 && value < episode.duration - finishedMargin ? value : 0;
  }

  function clock(seconds) {
    const value = Math.floor(seconds);
    return Math.floor(value / 60) + ':' + String(value % 60).padStart(2, '0');
  }

  function position() {
    return queuedSeek ?? pendingPosition ?? audio.currentTime;
  }

  function savePosition() {
    const { key } = catalog[index];
    lastSaved = position();
    positions[key] = lastSaved;
    try { localStorage.setItem(storageKey, JSON.stringify({ key, position: lastSaved, positions })); } catch {}
  }

  function updateTime() {
    const duration = Number.isFinite(audio.duration) ? audio.duration : catalog[index].duration;
    ui.position.max = duration;
    if (!ui.position.matches(':active')) ui.position.value = position();
    ui.time.textContent = clock(position()) + ' / ' + clock(duration);
  }

  function setStatus(status) {
    ui.status.textContent = status;
    ui.status.parentElement.dataset.live = String(status === 'Playing');
    ui.play.setAttribute('aria-pressed', String(wantsPlayback));
    ui.play.setAttribute('aria-label', wantsPlayback ? 'Pause episode' : 'Play episode');
    if (session && podcastSelected) session.playbackState = status === 'Playing' ? 'playing' : 'paused';
  }

  function updateVolume() {
    audio.volume = radio.volume / 100;
    ui.volume.textContent = 'VOL ' + String(radio.volume).padStart(2, '0');
    ui.quieter.disabled = radio.volume === 0;
    ui.louder.disabled = radio.volume === 100;
  }

  function updateEpisode() {
    const episode = catalog[index];
    ui.show.textContent = episode.show;
    ui.title.textContent = episode.title;
    ui.title.title = episode.title;
    currentButton?.removeAttribute('aria-current');
    currentButton = episodeButtons[index];
    currentButton.setAttribute('aria-current', 'true');
    ui.position.disabled = false;
    if (session && podcastSelected && window.MediaMetadata)
      session.metadata = new MediaMetadata({ title: episode.title, artist: episode.show });
    updateTime();
  }

  function seekEpisode(value) {
    if (!Number.isFinite(value)) return;
    const duration = Number.isFinite(audio.duration) ? audio.duration : catalog[index].duration;
    const offset = Math.max(0, Math.min(duration, value));
    if (audio.readyState >= 1 && audio.src) {
      queuedSeek = offset;
      clearTimeout(seekTimer);
      seekTimer = setTimeout(applySeek, 125);
    } else {
      pendingPosition = offset;
    }
    updateTime();
    savePosition();
  }

  function applySeek() {
    if (queuedSeek === undefined) return;
    clearTimeout(seekTimer);
    const offset = queuedSeek;
    queuedSeek = undefined;
    if (audio.error) {
      pendingPosition = offset;
      return;
    }
    audio.currentTime = offset;
    watchFrom(offset);
  }

  function watchFrom(offset) {
    lastPosition = offset;
    progressAt = dataAt = performance.now();
  }

  // Loads the episode at the current position. A fresh address avoids reusing a broken connection.
  function loadEpisode(fresh) {
    pendingPosition = position();
    clearTimeout(seekTimer);
    queuedSeek = undefined;
    audio.src = mediaBase + catalog[index].key + '.ogg' + (fresh ? '?radio_retry=' + Date.now() : '');
  }

  function startPlayback() {
    const request = ++playRequest;
    retryAt = undefined;
    watchFrom(position());
    setStatus(failures > 1 ? 'Signal lost' : 'Buffering');
    audio.play().catch(error => {
      // An interrupted start is handled by the pause event.
      if (request !== playRequest || error.name === 'AbortError') return;
      if (error.name === 'NotAllowedError') stoppedOutside();
      else retryLater();
    });
  }

  function reconnect() {
    failures++;
    loadEpisode(true);
    startPlayback();
  }

  function retryLater() {
    if (!wantsPlayback || retryAt !== undefined) return;
    retryAt = performance.now() + (failures === 0 ? 350 : Math.min(15000, 4000 * failures));
    setStatus(failures > 0 ? 'Signal lost' : 'Buffering');
    savePosition();
  }

  // The browser, the system or another app stopped the episode, so the button has to offer Play again.
  function stoppedOutside() {
    playRequest++;
    wantsPlayback = false;
    retryAt = undefined;
    failures = 0;
    setStatus('Standby');
    savePosition();
  }

  function checkSignal() {
    if (!wantsPlayback) return;
    const now = performance.now();
    if (retryAt !== undefined) {
      if (now >= retryAt) reconnect();
      return;
    }
    if (audio.paused || audio.ended || queuedSeek !== undefined) return;
    if (pendingPosition === undefined && !audio.seeking && Math.abs(audio.currentTime - lastPosition) > 0.02) {
      lastPosition = audio.currentTime;
      progressAt = now;
      failures = 0;
      return;
    }
    const limit = signalTimeouts[Math.min(failures, signalTimeouts.length - 1)];
    const waited = now - progressAt;
    if (waited >= limit && (now - dataAt >= signalQuietTime || waited >= limit * slowSignalFactor)) reconnect();
  }

  function playEpisode() {
    if (!podcastSelected || wantsPlayback) return;
    if (pendingPosition >= catalog[index].duration - 0.25) pendingPosition = 0;
    wantsPlayback = true;
    failures = 0;
    if (navigator.audioSession) {
      try { navigator.audioSession.type = 'playback'; } catch {}
    }
    if (audio.error || !audio.src) loadEpisode(Boolean(audio.error));
    else if (audio.ended) audio.currentTime = 0;
    startPlayback();
  }

  function pauseEpisode() {
    playRequest++;
    wantsPlayback = false;
    retryAt = undefined;
    applySeek();
    audio.pause();
    setStatus('Standby');
    savePosition();
  }

  function selectEpisode(nextIndex) {
    if (index !== nextIndex) {
      pauseEpisode();
      index = nextIndex;
      pendingPosition = savedPosition(catalog[index]);
      audio.removeAttribute('src');
      audio.load();
      updateEpisode();
      savePosition();
    }
    playEpisode();
  }

  const shows = new Map();
  catalog.forEach((episode, episodeIndex) => {
    let list = shows.get(episode.show);
    if (!list) {
      const group = document.createElement('details');
      const title = document.createElement('summary');
      list = document.createElement('ul');
      group.name = 'podcast-shows';
      title.textContent = episode.show;
      group.append(title, list);
      ui.directory.append(group);
      shows.set(episode.show, list);
    }
    const row = document.createElement('li');
    const button = document.createElement('button');
    const title = document.createElement('span');
    const duration = document.createElement('span');
    button.type = 'button';
    title.textContent = episode.title;
    duration.textContent = clock(episode.duration);
    duration.setAttribute('aria-hidden', 'true');
    button.append(title, duration);
    button.addEventListener('click', () => selectEpisode(episodeIndex));
    row.append(button);
    list.append(row);
    episodeButtons.push(button);
  });

  function selectDeck(podcasts, moveFocus = true) {
    if (podcastSelected === podcasts) return;
    podcastSelected = podcasts;
    radioPanel.classList.toggle('is-front', !podcasts);
    podcastPanel.classList.toggle('is-front', podcasts);
    document.getElementById('radio-controls').inert = podcasts;
    ui.controls.inert = !podcasts;
    showRadio.hidden = !podcasts;
    showPodcasts.hidden = podcasts;
    if (moveFocus) (podcasts ? showRadio : showPodcasts).focus({ preventScroll: true });
    if (podcasts) {
      radio.setActive(false);
      radio.setMediaActions({
        play: playEpisode, pause: pauseEpisode, stop: pauseEpisode,
        previoustrack: null, nexttrack: null,
        seekbackward: event => seekEpisode(position() - (event.seekOffset ?? 15)),
        seekforward: event => seekEpisode(position() + (event.seekOffset ?? 15)),
        seekto: event => seekEpisode(event.seekTime)
      });
      updateEpisode();
      updateVolume();
      setStatus('Standby');
      if (resumeOnReturn) playEpisode();
    } else {
      resumeOnReturn = wantsPlayback;
      pauseEpisode();
      if (navigator.audioSession) {
        try { navigator.audioSession.type = 'auto'; } catch {}
      }
      radio.setMediaActions({ seekbackward: null, seekforward: null, seekto: null });
      radio.setActive(true);
    }
  }

  // Only GTA 6 has podcasts, so the other games show the radio deck on its own.
  function updateAvailability() {
    if (!radio.hasPodcasts) selectDeck(false, false);
    podcastPanel.parentElement.parentElement.classList.toggle('radio-only', !radio.hasPodcasts);
  }

  document.addEventListener('radiogamechange', updateAvailability);
  showRadio.addEventListener('click', () => selectDeck(false));
  showPodcasts.addEventListener('click', () => selectDeck(true));
  ui.back.addEventListener('click', () => seekEpisode(position() - 15));
  ui.forward.addEventListener('click', () => seekEpisode(position() + 15));
  ui.play.addEventListener('click', () => wantsPlayback ? pauseEpisode() : playEpisode());
  ui.position.addEventListener('change', () => seekEpisode(ui.position.valueAsNumber));
  for (const [button, direction] of [[ui.quieter, -1], [ui.louder, 1]]) {
    button.addEventListener('click', () => {
      radio.changeVolume(direction);
      updateVolume();
    });
  }
  audio.addEventListener('loadedmetadata', () => {
    if (pendingPosition !== undefined) {
      if (pendingPosition > 0) audio.currentTime = Math.min(audio.duration, pendingPosition);
      pendingPosition = undefined;
    }
    updateTime();
  });
  audio.addEventListener('timeupdate', () => {
    updateTime();
    // The car can close the page without warning, so the place is also saved along the way.
    if (wantsPlayback && Math.abs(position() - lastSaved) >= saveInterval) savePosition();
  });
  audio.addEventListener('progress', () => { dataAt = performance.now(); });
  audio.addEventListener('waiting', () => { if (wantsPlayback) setStatus('Buffering'); });
  audio.addEventListener('playing', () => {
    if (audio.paused) return;
    if (!podcastSelected) {
      audio.pause();
      return;
    }
    // The system can also resume an episode it interrupted.
    if (!wantsPlayback) watchFrom(audio.currentTime);
    wantsPlayback = true;
    setStatus('Playing');
  });
  audio.addEventListener('seeked', () => {
    if (wantsPlayback && !audio.paused && audio.readyState >= 3) setStatus('Playing');
  });
  audio.addEventListener('pause', () => {
    if (!audio.paused || audio.ended) return;
    if (!wantsPlayback) savePosition();
    else if (retryAt === undefined) stoppedOutside();
  });
  audio.addEventListener('ended', () => {
    wantsPlayback = false;
    setStatus('Finished');
    savePosition();
  });
  audio.addEventListener('error', () => {
    console.warn('Podcast audio failed', audio.error?.code, audio.error?.message);
    retryLater();
  });
  window.addEventListener('pagehide', savePosition);
  updateEpisode();
  updateVolume();
  updateAvailability();
  setInterval(checkSignal, 250);
})();
