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
  let index = Math.max(0, catalog.findIndex(episode => episode.key === bookmark?.key));
  let pendingPosition = catalog[index].key === bookmark?.key && Number.isFinite(bookmark?.position) ?
    Math.max(0, Math.min(catalog[index].duration, bookmark.position)) : 0;
  let podcastSelected = false;
  let wantsPlayback = false;
  let resumeOnReturn = false;
  let playRequest = 0;
  let currentButton;
  let queuedSeek;
  let seekTimer;

  function clock(seconds) {
    const value = Math.floor(seconds);
    return Math.floor(value / 60) + ':' + String(value % 60).padStart(2, '0');
  }

  function position() {
    return queuedSeek ?? pendingPosition ?? audio.currentTime;
  }

  function savePosition() {
    try { localStorage.setItem(storageKey, JSON.stringify({ key: catalog[index].key, position: position() })); } catch {}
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
    audio.currentTime = offset;
  }

  function playEpisode() {
    if (!podcastSelected || wantsPlayback) return;
    if (pendingPosition >= catalog[index].duration - 0.25) pendingPosition = 0;
    wantsPlayback = true;
    const request = ++playRequest;
    if (navigator.audioSession) {
      try { navigator.audioSession.type = 'playback'; } catch {}
    }
    if (audio.error) {
      pendingPosition = position();
      audio.src = mediaBase + catalog[index].key + '.ogg?radio_retry=' + Date.now();
    } else if (!audio.src) {
      audio.src = mediaBase + catalog[index].key + '.ogg';
    } else if (audio.ended) audio.currentTime = 0;
    setStatus('Buffering');
    audio.play().catch(() => {
      if (request !== playRequest) return;
      wantsPlayback = false;
      setStatus('Audio unavailable');
    });
  }

  function pauseEpisode() {
    playRequest++;
    wantsPlayback = false;
    applySeek();
    audio.pause();
    setStatus('Standby');
    savePosition();
  }

  function selectEpisode(nextIndex) {
    if (index !== nextIndex) {
      pauseEpisode();
      index = nextIndex;
      pendingPosition = 0;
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
  audio.addEventListener('timeupdate', updateTime);
  audio.addEventListener('waiting', () => { if (wantsPlayback) setStatus('Buffering'); });
  audio.addEventListener('playing', () => { if (wantsPlayback) setStatus('Playing'); });
  audio.addEventListener('seeked', () => {
    if (wantsPlayback && !audio.paused && audio.readyState >= 3) setStatus('Playing');
  });
  audio.addEventListener('pause', () => { if (!wantsPlayback && audio.paused) savePosition(); });
  audio.addEventListener('ended', () => {
    wantsPlayback = false;
    setStatus('Finished');
    savePosition();
  });
  audio.addEventListener('error', () => {
    if (!wantsPlayback) return;
    wantsPlayback = false;
    setStatus('Audio unavailable');
  });
  window.addEventListener('pagehide', savePosition);
  updateEpisode();
  updateVolume();
  updateAvailability();
})();
