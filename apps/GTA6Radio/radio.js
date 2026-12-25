'use strict';

const library = 'https://leonidapedia.wiki/';
const desktopAudio = window.radioDesktopAudio;
const storageKey = desktopAudio ? 'gta6-radio-settings' : 'gta6-radio-html-settings';
const olderAudio = 'https://audio.gtamusic.fun/stations/';
const backupAudio = 'https://gtaradio.online/';
// Each source remembers when its stations last failed to load.
const createSource = (name, address) => ({ name, address, failures: new Map() });
const leonidaPedia = createSource('LeonidaPedia', library);
const gtaMusic = createSource('gtamusic.fun', olderAudio);
const backupSource = createSource('gtaradio.online', backupAudio);
const { epoch: startedAt, prepare, selection, sameSlot, labelAt } = window.RadioSchedule;
const ui = Object.fromEntries([
  'status', 'channel', 'station', 'station-logo', 'needle', 'position', 'program', 'level', 'prev', 'next',
  'power', 'quieter', 'louder', 'retry', 'source', 'track-marquee', 'marquee-strip', 'track-text', 'track-repeat', 'radio-deck', 'game-name', 'favorite'
].map(id => [id, document.getElementById(id)]));

function createGame(game, audioBase, source) {
  const stations = game.stations.map(station => {
    // The backup is another recording, so the song times do not apply to it.
    const backup = station.backup && prepare({ ...station, tracks: [{ ...station.backup, cues: [] }],
      source: backupSource, note: 'Backup source: song names not available' }, backupAudio);
    return prepare({ ...station, source, backup }, audioBase);
  }).filter(station => station.regular.duration > 0);
  const entry = { ...game, stations, index: 0 };
  // Favorites mix stations from every game, so each station knows where it came from.
  for (const station of stations) {
    station.home = entry;
    station.key = game.id + '/' + station.id;
  }
  return entry;
}

const games = [
  ...(window.olderRadioGames || []).map(game => createGame(game, olderAudio, gtaMusic)),
  createGame({
    id: 'vi', name: 'GTA 6', page: library + 'radio/', stations: window.radioStations || []
  }, library, leonidaPedia)
];
// The star works like one more game. Its list holds the same station objects as the games above.
const favorites = { id: 'fav', name: 'Favorites', stations: [], index: 0 };
const favoritesKey = 'gta6-radio-favorites';
try {
  const known = new Map(games.flatMap(entry => entry.stations).map(station => [station.key, station]));
  const keys = JSON.parse(localStorage.getItem(favoritesKey));
  favorites.stations = [...new Set(keys)].map(key => known.get(key)).filter(Boolean);
} catch {}
games.unshift(favorites);
// A station unstarred while listening to the favorites stays tuned until the listener moves on.
let unstarred;
let resumeFromEmpty = false;
const gameButtons = [...document.querySelectorAll('[data-game]')];

let saved;
try { saved = JSON.parse(localStorage.getItem(storageKey)); } catch {}
const defaults = window.radioDefaults || {};
// iPhones only play through elements that the listener's tap has unlocked. Songs on one station share an element.
// The first tap also unlocks a few spare ones, which get the next stations ready.
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let mobileAudio = ios ? new Audio() : undefined;
const firstMobileAudio = mobileAudio;
const spareAudioCount = 4;
let spareAudio = [];
let sparesAllowed = ios;
// Apple's player stops to buffer again whenever the playback speed changes.
const fixedSpeed = ios || /^Apple/.test(navigator.vendor);
const mediaSession = navigator.mediaSession;
// Settings saved before the older games were added hold a single GTA 6 station.
const savedStations = saved?.stations || { vi: saved?.station || defaults.station };
for (const entry of games)
  entry.index = Math.max(0, entry.stations.findIndex(station => stationId(entry, station) === savedStations[entry.id]));
let game = games.find(entry => entry.id === saved?.game) || games.at(-1);
let { stations, index } = game;
let dialTicks = [];
let volume = saved?.volume ?? defaults.volume ?? 55;
volume = Number.isFinite(volume) ? Math.max(0, Math.min(100, volume)) : 55;
let powered = false;
let radioDeckActive = true;
let resumeRadio = false;
let hasUsedPower = false;
let tuningStation = false;
let active;
let standby;
let previews = [];
let changedStationAt = -Infinity;
let recentStation;
let seekDirection = 1;
let seekHover;
let noise;
let noiseTimer;
let noiseStopTimer;
let noiseSources;
let passTimer;
let departing;
let fuzzUntil = 0;
let marqueeAnimation;
let tunedStation;
let onBackup = false;
let notice = '';
const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
const preloadWindow = 30;
const preloadHeadroom = 6;
// How much the current station has to hold before the next ones may load, and when they have to stop again.
const previewHeadroom = 5;
const slowPreviewHeadroom = 20;
const previewReleaseHeadroom = 3;
const quickLoadingRate = 4;
const previewTimeout = 10000;
const previewRetryDelay = 10000;
// A station that is ready may start this many seconds behind the broadcast clock.
const previewMaximumLag = 25;
const previewRefreshLag = 15;
const previewRefreshPeriod = 60000;
const shortRecordingLimit = 6;
const seekHoverDelayMs = 150;
const minimumPreloadHeadroom = 3;
const networkLoading = 2;
// How long to wait for sound before checking the connection. Asking for the stream again throws away what a
// slow connection has loaded, so that only happens when nothing arrives and a new request could do better.
const signalTimeouts = [5000, 10000, 20000, 30000];
const signalQuietTime = 3000;
const slowSignalLimit = 90000;
const offlinePatience = 12000;
// A long recording starts with an index of up to several megabytes, and browsers do not report its progress.
// The longer the recording, the bigger the index.
const indexPatience = [15000, 45000, 90000];
const indexPatiencePerSecond = 5.5;
const laggyResponseMs = 600;
const connectionRecheckMs = 1500;
const sourceRecheckMs = 10 * 60 * 1000;
const responseTimeout = 2500;
const stallTimeout = 4500;
// Changing stations: the old one breaks up into the fuzz, the dial passes others, the new one breaks through.
const departureMs = 450;
const arrivalMs = 600;
const minimumFuzzMs = 250;
const flutterMs = 45;
const tuningLeadInSeconds = 3;
// Audio has to load this much faster than it plays. Slower connections need a bigger reserve first.
const steadyLoadingRate = 1.5;
const slowLeadInSeconds = 10;
const slowLeadInWait = 15;
const handoffBufferWaitLimit = 2000;
const recentStationLifetime = 30000;
const boundaryPreloadLeadMs = 5000;
const boundaryPreloadDelayMs = 1200;
const boundaryHoldMs = 2500;

async function enableStreamingWorker() {
  if (location.protocol === 'file:' || !window.isSecureContext || !navigator.serviceWorker) return;
  const workerUrl = new URL('stream-worker.js', location.href);
  const scope = new URL('./', workerUrl).href;
  const registration = await navigator.serviceWorker.getRegistration(scope);
  if (registration?.scope === scope) {
    const worker = registration.installing ?? registration.waiting ?? registration.active;
    if (worker && worker.scriptURL !== workerUrl.href) return;
  }
  await navigator.serviceWorker.register(workerUrl);
}

function loadAudio(audio, track, fresh = false) {
  const url = new URL(track.url);
  if (fresh) {
    // Give the browser a fresh cache key after a failed media request.
    const nonce = crypto.getRandomValues(new Uint32Array(2)).join('-');
    url.searchParams.set('radio_retry', nonce);
  }
  if (!fresh && desktopAudio?.load(audio, url.href)) return;
  audio.src = url.href;
}

function currentStation() {
  return stations[index];
}

function sourceFailing(station) {
  const { failures } = station.source;
  for (const [failed, at] of failures) if (Date.now() - at > sourceRecheckMs) failures.delete(failed);
  // One failed station can be a missing file. Two mean the whole source is in trouble.
  return failures.has(station) || failures.size > 1;
}

// The current station as it is being played: its own recordings, or the backup while the source is down.
function playingStation() {
  const station = currentStation();
  if (station !== tunedStation) {
    tunedStation = station;
    notice = '';
    onBackup = Boolean(station?.backup) && sourceFailing(station) && !sourceFailing(station.backup);
  }
  return onBackup ? station.backup : station;
}

function stationId(entry, station) {
  return entry === favorites ? station?.key : station?.id;
}

function isFavorite(station) {
  return station !== unstarred && favorites.stations.includes(station);
}

function saveFavorites() {
  try {
    localStorage.setItem(favoritesKey, JSON.stringify(favorites.stations.filter(isFavorite).map(station => station.key)));
  } catch {}
}

function removeFavorite(station) {
  const position = favorites.stations.indexOf(station);
  favorites.stations.splice(position, 1);
  if (position < favorites.index) favorites.index--;
  if (favorites.index >= favorites.stations.length) favorites.index = 0;
}

function toggleFavorite() {
  const station = currentStation();
  if (!station) return;
  if (game === favorites) unstarred = unstarred ? undefined : station;
  else if (isFavorite(station)) removeFavorite(station);
  else favorites.stations.push(station);
  saveFavorites();
  displayFavorite();
}

function saveSettings() {
  try {
    game.index = index;
    const tuned = Object.fromEntries(games.map(entry => [entry.id, stationId(entry, entry.stations[entry.index])]));
    localStorage.setItem(storageKey, JSON.stringify({ game: game.id, stations: tuned, volume }));
  } catch {}
}

function pad(value) { return String(value).padStart(2, '0'); }

function formatTime(position) {
  const seconds = Math.floor(position);
  const hours = Math.floor(seconds / 3600);
  return (hours ? hours + ':' : '') + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60);
}

// The sound of an FM receiver between stations. With no station the hiss is loud and dull. A weak station
// makes it quieter and thinner, with crackle where the two meet.
function createNoiseBuffers(context) {
  const { sampleRate } = context;
  const length = sampleRate * 4;
  const buffers = Object.fromEntries(['open', 'weak', 'crackle']
    .map(name => [name, context.createBuffer(1, length, sampleRate)]));
  const open = buffers.open.getChannelData(0);
  const weak = buffers.weak.getChannelData(0);
  const crackle = buffers.crackle.getChannelData(0);
  // FM receivers in the US cut the treble from 2122 Hz (75 microseconds). That is what makes the hiss dull.
  const smoothing = 1 - Math.exp(-2 * Math.PI * 2122 / sampleRate);
  const clickDecay = Math.exp(-1 / (sampleRate * 0.0004));
  let low = 0;
  let click = 0;
  for (let i = 0; i < length; i++) {
    const white = Math.random() * 2 - 1;
    low += smoothing * (white - low);
    open[i] = low;
    weak[i] = (white - low) * 0.3;
    click *= clickDecay;
    if (Math.random() < 70 / sampleRate) click = (Math.random() * 2 - 1) * 0.9;
    crackle[i] = click;
  }
  return buffers;
}

function enableTuningNoise() {
  try {
    if (!noise && window.AudioContext) {
      const context = new window.AudioContext();
      const gain = context.createGain();
      gain.gain.value = 0;
      const speaker = context.createBiquadFilter();
      speaker.type = 'lowpass';
      speaker.frequency.value = 9000;
      speaker.connect(gain);
      gain.connect(context.destination);
      const hiss = context.createGain();
      hiss.connect(speaker);
      const layers = {};
      for (const name of ['open', 'weak', 'crackle', 'passes']) {
        layers[name] = context.createGain();
        layers[name].gain.value = 0;
        layers[name].connect(name === 'passes' ? speaker : hiss);
      }
      noise = { context, buffers: createNoiseBuffers(context), layers, hiss: hiss.gain, gain };
    }
    noise?.context.resume().catch(() => {});
  } catch {
    // Playback still works when the audio device cannot create a second output stream.
  }
}

function noiseReady() {
  return !document.hidden && volume > 0 && noise?.context.state === 'running';
}

function holdNoiseGain(gain, now) {
  if (typeof gain.cancelAndHoldAtTime === 'function') {
    gain.cancelAndHoldAtTime(now);
    return;
  }
  const level = gain.value;
  gain.cancelScheduledValues(now);
  gain.setValueAtTime(level, now);
}

function setNoiseLevel() {
  if (!noise || !noiseSources || noiseStopTimer !== undefined) return;
  const gain = noise.gain.gain;
  const now = noise.context.currentTime;
  holdNoiseGain(gain, now);
  gain.setTargetAtTime(volume / 100 * 0.45, now, 0.02);
}

// Each row is [part of the time, open hiss, weak-station hiss, crackle, passing stations].
const noiseShapes = {
  leaving: [[0.25, 0.05, 0.35, 0.3, 0], [0.55, 0.45, 0.7, 1, 0.5], [1, 1, 0.2, 0.2, 1]],
  between: [[1, 1, 0.2, 0.2, 1]],
  arriving: [[0.35, 0.55, 0.7, 1, 0.3], [0.7, 0.08, 0.4, 0.4, 0], [1, 0, 0, 0, 0]]
};

function shapeNoise(shape, durationMs) {
  const now = noise.context.currentTime;
  Object.values(noise.layers).forEach(({ gain }, layer) => {
    holdNoiseGain(gain, now);
    for (const [part, ...levels] of noiseShapes[shape])
      gain.linearRampToValueAtTime(levels[layer], now + part * durationMs / 1000);
  });
}

// A made-up station sliding past the dial: a muffled voice or a bit of music, sometimes with the falling
// and rising whistle of two carriers meeting.
function passStation() {
  const { context, layers, hiss } = noise;
  const now = context.currentTime;
  const length = 0.45 + Math.random() * 0.4;
  const middle = now + length / 2;
  const end = now + length;
  const random = (from, to) => from + Math.random() * (to - from);
  const swell = context.createGain();
  swell.gain.setValueAtTime(0, now);
  swell.gain.linearRampToValueAtTime(1, middle);
  swell.gain.linearRampToValueAtTime(0, end);
  swell.connect(layers.passes);
  // An FM receiver quiets its own hiss as soon as it catches a station.
  holdNoiseGain(hiss, now);
  hiss.linearRampToValueAtTime(0.3, middle);
  hiss.linearRampToValueAtTime(1, end);
  const play = (type, frequency) => {
    const tone = context.createOscillator();
    tone.type = type;
    tone.frequency.value = frequency;
    tone.start(now);
    tone.stop(end);
    return tone;
  };

  const isMusic = Math.random() < 0.5;
  const pitch = isMusic ? random(180, 330) : random(100, 200);
  const tones = (isMusic ? [1, 1.26, 1.5] : [1]).map(ratio => play('sawtooth', pitch * ratio));
  const beats = context.createGain();
  beats.gain.value = 0;
  const formants = [[300, 800, 3], [1000, 2300, 5]].map(([low, high, sharpness]) => {
    const filter = context.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = random(low, high);
    filter.Q.value = isMusic ? 0.7 : sharpness;
    filter.connect(beats);
    for (const tone of tones) tone.connect(filter);
    return { filter, low, high };
  });
  for (let at = now; at < end;) {
    const step = isMusic ? 0.14 : random(0.07, 0.17);
    beats.gain.setTargetAtTime(random(0.5, 1), at, 0.012);
    beats.gain.setTargetAtTime(0.1, at + step * 0.6, 0.02);
    if (!isMusic) {
      tones[0].frequency.setTargetAtTime(pitch * random(0.85, 1.25), at, 0.04);
      for (const { filter, low, high } of formants) filter.frequency.setTargetAtTime(random(low, high), at, 0.03);
    }
    at += step;
  }
  const level = context.createGain();
  level.gain.value = isMusic ? 0.6 : 2.2;
  beats.connect(level);
  level.connect(swell);

  if (Math.random() < 0.4) {
    const top = random(1800, 3000);
    const whistle = play('sine', top);
    whistle.frequency.setValueAtTime(top, now);
    whistle.frequency.linearRampToValueAtTime(80, middle);
    whistle.frequency.linearRampToValueAtTime(top * random(0.6, 1), end);
    const whistleLevel = context.createGain();
    whistleLevel.gain.value = 0.1;
    whistle.connect(whistleLevel);
    whistleLevel.connect(swell);
  }
  tones[0].addEventListener('ended', () => swell.disconnect());
}

function schedulePass(delay) {
  clearTimeout(passTimer);
  passTimer = setTimeout(() => {
    passStation();
    schedulePass(700 + Math.random() * 900);
  }, delay);
}

function clearPlaybackFade(request) {
  clearInterval(request.fadeTimer);
  request.fadeTimer = undefined;
  request.fadeStartedAt = undefined;
}

// How loud a station is for a signal strength from 0 to 1. In between, it flutters like a weak station.
function signalLevel(fade, strength) {
  const now = performance.now();
  if (fade.flutter === undefined || now - fade.flutterAt >= flutterMs) {
    fade.flutter = Math.random() * 0.7;
    fade.flutterAt = now;
  }
  const clear = Math.max(0, Math.min(1, (strength - 0.15) / 0.7));
  return clear * clear * (3 - 2 * clear) * (1 - 4 * clear * (1 - clear) * fade.flutter);
}

function setAudioLevel(audio, level) {
  audio.volume = volume / 100 * level;
  // iPhones ignore the volume set here, so there the station cuts in and out instead.
  if (ios) audio.muted = level < 0.35;
}

function applyPlaybackVolume(request) {
  if (request.fadeStartedAt !== undefined && !request.tuningMuted) {
    const strength = (performance.now() - request.fadeStartedAt) / arrivalMs;
    if (strength < 1) {
      setAudioLevel(request.audio, signalLevel(request, strength));
      return;
    }
    clearPlaybackFade(request);
    setAudioLevel(request.audio, 1);
    return;
  }
  request.audio.volume = request.tuningMuted ? 0 : volume / 100;
}

function holdPlaybackForNoise() {
  if (!active) return;
  clearPlaybackFade(active);
  active.tuningMuted = true;
  applyPlaybackVolume(active);
}

function fadeInPlayback(request) {
  // iPhones can report the start of playback twice.
  if (request.fadeTimer !== undefined) return;
  clearPlaybackFade(request);
  if (noiseReady() && noiseSources && noiseStopTimer === undefined) {
    request.fadeStartedAt = performance.now();
    request.fadeTimer = setInterval(() => applyPlaybackVolume(request), 12);
  }
  request.tuningMuted = false;
  applyPlaybackVolume(request);
}

// The old station plays on while it fades. The next one is already loading, except on an iPhone without a
// spare element.
function startDeparture(request, station) {
  finishDeparture();
  const { audio } = request;
  const startedAt = performance.now();
  const departure = { request, station, audio, level: ios ? 1 : Math.min(1, audio.volume * 100 / volume) };
  departing = departure;
  departure.timer = setInterval(() => {
    const strength = 1 - (performance.now() - startedAt) / departureMs;
    if (strength <= 0) finishDeparture();
    else setAudioLevel(audio, departure.level * signalLevel(departure, strength));
  }, 12);
  fuzzUntil = startedAt + departureMs + minimumFuzzMs;
  startNoise();
  shapeNoise('leaving', departureMs);
  schedulePass(departureMs * 0.7);
}

function finishDeparture() {
  if (!departing) return;
  const { request, station, audio, timer, loadNext } = departing;
  departing = undefined;
  clearInterval(timer);
  if (audio === mobileAudio) {
    audio.muted = true;
    loadNext?.();
  } else {
    setAudioLevel(audio, 0);
    retireAudio(request, station);
  }
}

function startNoise() {
  clearTimeout(noiseTimer);
  clearTimeout(noiseStopTimer);
  noiseTimer = noiseStopTimer = undefined;
  if (!noiseSources) {
    noiseSources = Object.entries(noise.buffers).map(([name, buffer]) => {
      const source = noise.context.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      source.connect(noise.layers[name]);
      source.start(0, Math.random() * buffer.duration);
      return source;
    });
  }
  holdPlaybackForNoise();
  setNoiseLevel();
}

function setTuningNoise(wanted, live = false) {
  wanted = wanted && !document.hidden;
  if (!noise) return;
  if (wanted) {
    if (noiseSources && noiseStopTimer === undefined) {
      holdPlaybackForNoise();
      setNoiseLevel();
    } else if (noiseTimer === undefined) {
      const begin = () => {
        startNoise();
        shapeNoise('between', 120);
        schedulePass(500);
      };
      if (noiseSources) begin();
      else noiseTimer = setTimeout(begin, 150);
    }
  } else {
    clearTimeout(noiseTimer);
    noiseTimer = undefined;
    if (noiseSources && noiseStopTimer === undefined) {
      clearTimeout(passTimer);
      const fadeMs = live ? arrivalMs : 60;
      if (live) {
        shapeNoise('arriving', fadeMs);
      } else {
        const gain = noise.gain.gain;
        const now = noise.context.currentTime;
        holdNoiseGain(gain, now);
        gain.linearRampToValueAtTime(0, now + fadeMs / 1000);
      }
      noiseStopTimer = setTimeout(() => {
        noiseStopTimer = undefined;
        for (const source of noiseSources) {
          source.stop();
          source.disconnect();
        }
        noiseSources = undefined;
        for (const { gain } of Object.values(noise.layers)) {
          gain.cancelScheduledValues(0);
          gain.value = 0;
        }
      }, fadeMs + 25);
    }
  }
}

function displayStatus(message, live = false) {
  ui.status.textContent = message;
  ui.status.parentElement.dataset.live = String(live);
  // The fuzz also covers the switch to a backup source. It stops when there is nothing left to switch to.
  const switching = notice && onBackup && !sourceFailing(playingStation());
  setTuningNoise(powered && tuningStation &&
    (message === 'Tuning' || message === 'Retuning' || message === 'Buffering' || switching && !live), live);
}

function updateControls() {
  ui.level.textContent = 'VOL ' + pad(volume);
  ui.power.disabled = stations.length === 0;
  ui.power.setAttribute('aria-pressed', String(powered));
  ui.prev.disabled = ui.next.disabled = stations.length < 2;
  ui.quieter.disabled = volume === 0;
  ui.louder.disabled = volume === 100;
}

function displayGame() {
  for (const tick of dialTicks) tick.remove();
  dialTicks = stations.map((_, position) => {
    const tick = document.createElement('span');
    tick.className = 'dial-tick';
    tick.style.left = stations.length > 1 ? (position * 100 / (stations.length - 1)) + '%' : '0%';
    return tick;
  });
  ui.needle.before(...dialTicks);
  ui['radio-deck'].setAttribute('aria-label', game.name + ' Radio');
  document.title = game.name + ' Radio';
  for (const button of gameButtons)
    button.setAttribute('aria-pressed', String(button.dataset.game === game.id));
}

function displayFavorite() {
  const starred = isFavorite(currentStation());
  ui.favorite.setAttribute('aria-pressed', String(starred));
  ui.favorite.title = starred ? 'Remove from favorites' : 'Add to favorites';
}

function displayEmpty() {
  const empty = game === favorites;
  displayStatus(empty ? 'Favorites' : 'No stations found');
  ui['game-name'].textContent = game.name;
  ui.station.textContent = empty ? 'No favorites yet' : game.name + ' Radio';
  displayTrack(empty ? 'Tap the star on any station' : '');
  ui.channel.textContent = '\u2013 / \u2013';
  ui.position.textContent = '--:--';
  ui.program.hidden = true;
  ui.program.textContent = '';
  ui['station-logo'].hidden = true;
}

function displaySource() {
  const { source, slug } = playingStation();
  ui.source.textContent = 'Station audio from ' + source.name;
  ui.source.href = onBackup ? backupAudio : tunedStation.home.page + slug;
}

function displayStation() {
  const station = currentStation();
  ui.favorite.hidden = ui.needle.hidden = ui.source.hidden = !station;
  if (!station) {
    displayEmpty();
    return;
  }
  const { home } = station;
  ui['game-name'].textContent = (game === favorites ? '\u2605 ' : '') + home.name;
  displayFavorite();
  ui.station.textContent = station.name;
  ui.channel.textContent = pad(index + 1) + ' / ' + pad(stations.length);
  ui.needle.style.left = dialTicks[index].style.left;
  displaySource();
  const logo = ui['station-logo'];
  const logoSource = station.logo ? new URL(station.logo, library).href :
    window.olderRadioLogos?.[station.key];
  logo.hidden = !logoSource;
  if (logoSource) logo.src = logoSource;
  else logo.removeAttribute('src');
}

function fitMarquee() {
  const viewport = ui['track-marquee'];
  const strip = ui['marquee-strip'];
  const text = ui['track-text'];
  const duplicate = ui['track-repeat'];
  marqueeAnimation?.cancel();
  strip.classList.remove('is-scrolling');
  duplicate.hidden = true;
  if (!text.textContent || reducedMotion?.matches ||
    !viewport.clientWidth || text.scrollWidth <= viewport.clientWidth) return;

  strip.classList.add('is-scrolling');
  duplicate.hidden = false;
  const distance = duplicate.offsetLeft - text.offsetLeft;
  const duration = 1300 + distance / 0.036;
  marqueeAnimation = strip.animate([
    { transform: 'translateX(0)' },
    { transform: 'translateX(0)', offset: 1300 / duration },
    { transform: 'translateX(-' + distance + 'px)' }
  ], { duration, iterations: Infinity });
}

function displayTrack(label = '') {
  const viewport = ui['track-marquee'];
  const text = ui['track-text'];
  if (text.textContent === label) return false;
  text.textContent = label;
  ui['track-repeat'].textContent = label;
  viewport.title = label;
  fitMarquee();
  return true;
}

function displayLabel(label) {
  return displayTrack(notice || label || playingStation()?.note);
}

function displayNotice(message) {
  notice = message;
  displayTrack(message);
  displayStatus('Signal lost');
}

function updateMediaSession(label) {
  if (!mediaSession) return;
  if (label !== undefined && window.MediaMetadata) {
    mediaSession.metadata = new MediaMetadata({ title: label || currentStation().name, artist: currentStation().name });
  } else {
    mediaSession.metadata = null;
  }
  mediaSession.playbackState = powered ? 'playing' : 'none';
}

function unloadAudio(audio) {
  desktopAudio?.cancel(audio);
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  if (sparesAllowed && audio !== mobileAudio && !spareAudio.includes(audio)) spareAudio.push(audio);
}

function takeAudio() {
  return ios ? spareAudio.pop() : new Audio();
}

function unlockSpareAudio() {
  while (spareAudio.length < spareAudioCount) {
    const audio = new Audio();
    audio.load();
    spareAudio.push(audio);
  }
}

function releaseAudio(station) {
  if (!active) return;
  const request = active;
  active = undefined;
  clearPlaybackFade(request);
  clearInterval(request.primeTimer);
  request.listeners.abort();
  const { audio } = request;
  if (station && request.heard && !request.failed && !audio.paused && !audio.ended && noiseReady())
    startDeparture(request, station);
  else retireAudio(request, station);
}

function retireAudio(request, station) {
  const { audio } = request;
  if (audio === mobileAudio && powered) return;
  if (!ios && station && request.heard && !request.failed && !audio.error && !audio.ended &&
    !audio.seeking && audio.networkState !== networkLoading) {
    const now = Date.now();
    const entry = selection(station, now, startedAt, false);
    if (request.rotation === entry.rotation && request.track === entry.track &&
      hasAudioAhead(audio, tuningLeadInSeconds, entry.offset)) {
      releaseRecentStation();
      audio.pause();
      audio.preload = 'none';
      recentStation = { station, entry, audio, expiresAt: now + recentStationLifetime };
      return;
    }
  }
  // The station just left is the one behind the other seek button, so it stays ready.
  // While it is loading it would slow down the new one, unless that has what it needs.
  const idle = audio.networkState !== networkLoading || active?.audio.readyState >= 3;
  if (powered && idle && request.heard && !request.failed && !audio.error && !audio.ended &&
    wantedPreviews().includes(request.station) && !previews.some(preview => preview.station === request.station)) {
    audio.pause();
    audio.preload = 'metadata';
    previews.push({ station: request.station, entry: request.entry, audio,
      listeners: new AbortController(), startedAt: performance.now() });
    return;
  }
  unloadAudio(audio);
}

function releaseStandby() {
  if (!standby) return;
  releaseFollowing();
  const audio = standby.audio;
  standby = undefined;
  unloadAudio(audio);
}

function releaseFollowing() {
  if (!standby?.following) return;
  const { audio } = standby.following;
  standby.following = undefined;
  unloadAudio(audio);
}

function releasePreviews(unwanted = () => true) {
  const released = previews.filter(unwanted);
  previews = previews.filter(preview => !released.includes(preview));
  for (const { audio, listeners } of released) {
    listeners.abort();
    unloadAudio(audio);
  }
}

function previewLoading({ audio, startedAt: since }) {
  return (audio.seeking || audio.readyState < 2) && performance.now() - since < previewTimeout;
}

// Loads what a station needs to start quickly: its index and a little audio at the current position.
function previewStation(station) {
  const audio = takeAudio();
  if (!audio) return;
  const entry = selection(station, Date.now(), startedAt, false);
  const listeners = new AbortController();
  const preview = { station, entry, audio, listeners, startedAt: performance.now() };
  audio.addEventListener('loadedmetadata', () => findPreviewPosition(preview), { signal: listeners.signal });
  audio.preload = 'metadata';
  previews.push(preview);
  loadAudio(audio, entry.track);
}

function findPreviewPosition({ station, entry, audio }) {
  const current = selection(station, Date.now(), startedAt, false);
  if (sameSlot(current, entry) && current.offset > 0.25 && current.offset < audio.duration - 0.15)
    audio.currentTime = current.offset;
}

function wantedPreviews() {
  if (!radioDeckActive || document.hidden || navigator.connection?.saveData || !stations.length) return [];
  if (!powered) return ios || hasUsedPower ? [] : [playingStation()];
  const direction = seekHover && performance.now() - seekHover.enteredAt >= seekHoverDelayMs ?
    seekHover.direction : seekDirection;
  const wanted = [1, 2, -1].map(step => stations.at((index + step * direction) % stations.length));
  return [...new Set(wanted)].filter(station => station !== currentStation() && station !== recentStation?.station)
    .map(station => station.backup && sourceFailing(station) && !sourceFailing(station.backup) ? station.backup : station);
}

// The next stations never get to compete with the one being heard.
function roomForPreviews(request) {
  const { audio } = request;
  if (request.failed || request.held || standby?.audio.networkState === networkLoading) return false;
  // Short recordings have a small index, so on GTA 6 the next stations can load alongside.
  if (!request.heard) return !request.track.cues && request.preparedAt !== undefined && !audio.seeking;
  const ahead = bufferedAhead(audio);
  if (ahead < 0.5 && audio.readyState === 4) return true;
  if (ahead < previewReleaseHeadroom && !hasAudioAhead(audio, previewReleaseHeadroom)) {
    releasePreviews(previewLoading);
    return false;
  }
  const loaded = audio.currentTime + ahead - request.loadedFrom;
  if (loaded >= quickLoadingRate * (performance.now() - request.loadingSince) / 1000) request.quick = true;
  return hasAudioAhead(audio, request.quick ? previewHeadroom : slowPreviewHeadroom);
}

function updatePreviews() {
  const now = Date.now();
  const wanted = wantedPreviews();
  releasePreviews(({ station, entry, audio }) => {
    if (audio.error) station.previewFailedAt = now;
    return audio.error || !wanted.includes(station) || !sameSlot(entry, selection(station, now, startedAt, false));
  });
  if (powered && !(active && roomForPreviews(active))) return;
  if (performance.now() - changedStationAt < previewRefreshPeriod) {
    for (const preview of previews) {
      if (!previewLoading(preview) && preview.audio.readyState >= 2 &&
        selection(preview.station, now, startedAt, false).offset - preview.audio.currentTime > previewRefreshLag)
        findPreviewPosition(preview);
    }
  }
  if (previews.some(previewLoading)) return;
  const missing = wanted.find(station => !(now - station.previewFailedAt < previewRetryDelay) &&
    !previews.some(preview => preview.station === station));
  if (missing) previewStation(missing);
}

function releaseRecentStation() {
  if (!recentStation) return;
  const { audio } = recentStation;
  recentStation = undefined;
  unloadAudio(audio);
}

function canReuseRecentStation(station, entry) {
  if (recentStation?.station !== station || Date.now() >= recentStation.expiresAt ||
    !sameSlot(recentStation.entry, entry)) return false;
  const { audio } = recentStation;
  return !audio.error && !audio.seeking && audio.networkState !== networkLoading &&
    hasAudioAhead(audio, tuningLeadInSeconds, entry.offset);
}

function suspendLookahead() {
  releasePreviews(previewLoading);
  if (standby?.audio.networkState === networkLoading) releaseStandby();
  else if (standby?.following?.audio.networkState === networkLoading) releaseFollowing();
}

function preloadRecording(track) {
  const audio = new Audio();
  audio.preload = 'auto';
  if (track.from)
    audio.addEventListener('loadedmetadata', () => { audio.currentTime = track.from; }, { once: true });
  loadAudio(audio, track);
  return { audio, track };
}

function preloadAfterShortRecording(station, next) {
  const { audio } = standby;
  const duration = audio.duration;
  if (standby.following || !Number.isFinite(duration) || duration > shortRecordingLimit ||
    audio.readyState < 3 || audio.networkState === networkLoading || !hasAudioAhead(audio, duration)) return;

  const { track } = selection(station, next.endsAt, startedAt, false);
  if (track === next.track) return;
  releasePreviews(previewLoading);
  standby.following = preloadRecording(track);
}

function secondsLeft({ audio, track }) {
  // A recording can run on past the part that belongs to this track.
  const end = track.from + (track.end - track.start) / 1000;
  return (track.cues ? end : Number.isFinite(audio.duration) ? audio.duration : end) - audio.currentTime;
}

function preloadNext(station, request) {
  if (ios) return;
  const { audio } = request;
  const remaining = secondsLeft(request);
  if (!hasAudioAhead(audio, minimumPreloadHeadroom)) {
    suspendLookahead();
    return;
  }
  if (remaining > preloadWindow || audio.readyState < 3 || !hasAudioAhead(audio, preloadHeadroom)) return;
  if (remaining > 2 && audio.currentTime - request.firstPosition < 0.35) return;
  const next = selection(station, request.entry.endsAt, startedAt, false);
  if (standby?.track === next.track) {
    preloadAfterShortRecording(station, next);
    return;
  }
  releasePreviews(previewLoading);
  releaseStandby();
  standby = preloadRecording(next.track);
}

function playbackError(request, { retryable = true, timedOut = false, sourceSilent = false } = {}) {
  if (active !== request || request.failed) return;
  request.failed = true;
  const delay = timedOut || request.failures === 0 ? 350 : Math.min(15000, 4000 * request.failures);
  const sourceSuspect = !request.heard && (sourceSilent || request.failures > 0 || playingStation().source.failures.size > 0);
  if (retryable && sourceSuspect) checkSource(request, delay);
  else if (retryable) request.retryAt = performance.now() + delay;
  clearPlaybackFade(request);
  clearInterval(request.primeTimer);
  request.audio.pause();
  suspendLookahead();
  ui.retry.hidden = retryable && request.failures === 0;
  if (timedOut && !notice) displayStatus(tuningStation ? 'Retuning' : 'Buffering');
  else displayStatus(ui.retry.hidden ? 'Buffering' : 'Signal lost');
}

// Any answer counts, even an error page. No audio is requested.
async function responds(address) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), responseTimeout);
  try {
    await fetch(address, { method: 'HEAD', mode: 'no-cors', cache: 'no-store', signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Tells a source that is down apart from a connection that is down.
async function siteReachable() {
  if (navigator.onLine === false) return false;
  return !location.protocol.startsWith('http') || responds('defaults.js?check=' + Date.now());
}

// Runs when a station keeps failing. Until it decides, the request has no retry time and waits.
async function checkSource(request, delay) {
  const station = playingStation();
  const reachable = await siteReachable();
  if (active !== request) return;
  const retryLater = () => { request.retryAt = performance.now() + delay; };
  if (!reachable) {
    displayNotice('No internet connection. Still trying.');
    retryLater();
    return;
  }
  station.source.failures.set(station, Date.now());
  const other = onBackup ? tunedStation : tunedStation.backup;
  if (!other) {
    displayNotice(station.source.name + ' is not responding. Still trying.');
    retryLater();
    return;
  }
  const bothFailing = sourceFailing(other);
  displayNotice(bothFailing ? station.source.name + ' and ' + other.source.name + ' are not responding. Still trying.' :
    station.source.name + ' is not responding. Trying ' + other.source.name + '.');
  setTimeout(() => {
    if (active !== request) return;
    onBackup = !onBackup;
    displaySource();
    const failures = bothFailing ? Math.min(4, request.failures + 1) : 1;
    startAudio(other, selection(other, Date.now(), startedAt), { failures });
  }, bothFailing ? Math.max(delay, 4000) : 0);
}

function markOnAir(request) {
  request.heard = true;
  request.failures = 0;
  playingStation().source.failures.clear();
  notice = '';
  displayLabel(labelAt(request.track, request.audio.currentTime));
  fadeInPlayback(request);
  if (ios && request.fadeTimer === undefined) request.audio.muted = false;
  tuningStation = false;
  displayStatus('On air', true);
}

function finishPlaybackFade() {
  if (!active?.heard || active.fadeTimer === undefined) return;
  clearPlaybackFade(active);
  if (ios) active.audio.muted = false;
  applyPlaybackVolume(active);
}

// Chrome works out buffered times from file positions and counts the index at the start of a long recording as
// audio. The loaded part then shows up as a separate range, too late by the same amount.
const bufferShifts = new WeakMap();

function bufferShift(audio) {
  const known = bufferShifts.get(audio);
  if (known?.src === audio.src) return known.shift;
  const { buffered, currentTime, duration } = audio;
  if (audio.seeking || !(duration > 600)) return 0;
  for (let i = 0; i + 1 < buffered.length; i++) {
    const shift = buffered.start(i + 1) - buffered.start(i);
    if (buffered.start(i) <= currentTime + 0.025 && buffered.end(i) > currentTime && shift < duration * 0.03) {
      bufferShifts.set(audio, { src: audio.src, shift });
      return shift;
    }
  }
  return 0;
}

function bufferedAhead(audio, position = audio.currentTime) {
  const shift = bufferShift(audio);
  let ahead = 0;
  for (let i = 0; i < audio.buffered.length; i++) {
    const start = audio.buffered.start(i);
    const end = audio.buffered.end(i);
    if (start <= position + 0.025 && end > position) ahead = Math.max(ahead, end - position);
    if (shift && start - shift <= position + 0.025 && start > position) ahead = Math.max(ahead, end - shift - position);
  }
  return ahead;
}

function hasAudioAhead(audio, seconds, position = audio.currentTime) {
  const remaining = Number.isFinite(audio.duration) ? audio.duration - position : Infinity;
  return remaining > 0 && bufferedAhead(audio, position) >= Math.max(0, Math.min(seconds, remaining) - 0.04);
}

function trackLoading(request) {
  request.loadingSince = performance.now();
  request.readySince = undefined;
  request.loadedFrom = request.audio.currentTime + bufferedAhead(request.audio);
}

// Whether the station can start, or start again, without running dry a moment later.
function canKeepPlaying(request) {
  const { audio } = request;
  const now = performance.now();
  if (audio.readyState < 3) {
    request.readySince = undefined;
    return false;
  }
  request.readySince ??= now;
  if (!hasAudioAhead(audio, tuningLeadInSeconds)) {
    // Some browsers do not say how much they hold. Then their own "enough data" state has to do.
    return audio.readyState === 4 && now - request.readySince >= (bufferedAhead(audio) < 0.5 ? 600 : 6000);
  }
  const waited = (now - request.loadingSince) / 1000;
  const loaded = audio.currentTime + bufferedAhead(audio) - request.loadedFrom;
  return hasAudioAhead(audio, slowLeadInSeconds) || loaded >= waited * steadyLoadingRate || waited >= slowLeadInWait;
}

// After running dry, wait for a reserve instead of playing every bit of audio as it arrives. Apple's player
// does this by itself, and pausing it could stop the radio for good while the phone is locked.
function holdForReserve(request) {
  if (fixedSpeed || request.held || request.audio.paused || secondsLeft(request) < tuningLeadInSeconds) return;
  request.held = true;
  trackLoading(request);
  request.audio.pause();
}

function releaseHold(request) {
  if (!canKeepPlaying(request)) return;
  request.held = false;
  request.audio.play().catch(error => playbackError(request, { retryable: error.name !== 'NotAllowedError' }));
}

function primeStation(request) {
  if (request.primeTimer !== undefined) return;
  const { audio } = request;

  function check() {
    if (active !== request || request.failed) return;
    const broadcastTime = Date.now();
    if (broadcastTime >= request.entry.endsAt) {
      updateBroadcast();
      return;
    }
    prepareLiveTune(playingStation(), request, broadcastTime);
    if (audio.paused || audio.ended || audio.seeking || !canKeepPlaying(request)) {
      request.primeAt = undefined;
      return;
    }

    const now = performance.now();
    if (request.primeAt === undefined) {
      request.primeAt = now;
      request.primePosition = audio.currentTime;
      request.primeDuration = hasAudioAhead(audio, 6) ? 110 : 380;
      return;
    }
    if (now - request.primeAt < request.primeDuration ||
      audio.currentTime - request.primePosition < request.primeDuration * 0.0007) return;
    if (request.boundaryTrack && request.entry.endsAt - broadcastTime <= boundaryHoldMs &&
      (standby?.track !== request.boundaryTrack ||
      standby.audio.readyState < 3 || !hasAudioAhead(standby.audio, tuningLeadInSeconds))) return;
    if (now < fuzzUntil) return;

    clearInterval(request.primeTimer);
    request.primeTimer = undefined;
    markOnAir(request);
  }

  request.primeTimer = setInterval(check, 30);
  check();
}

function startAudio(station, entry, { failures = 0, departingStation, resumeAt, started = performance.now() } = {}) {
  const { track, rotation } = entry;
  const fresh = failures > 0;
  let returningAudio;
  // Back to the station that is still fading out: free its player so it can be used again.
  if (departing?.station === currentStation() && departing.audio !== mobileAudio) finishDeparture();
  if (!ios && !fresh && tuningStation && recentStation?.station === station) {
    if (canReuseRecentStation(station, entry)) {
      returningAudio = recentStation.audio;
      recentStation = undefined;
    } else {
      releaseRecentStation();
    }
  }
  const nearby = tuningStation && !fresh && !returningAudio && previews.find(preview =>
    preview.station === station && sameSlot(preview.entry, entry) && !preview.audio.error);
  if (nearby) {
    nearby.listeners.abort();
    previews = previews.filter(preview => preview !== nearby);
  }
  const next = !fresh && standby?.track === track && !standby.audio.error;
  let audio = returningAudio ?? nearby?.audio;
  if (ios) {
    // A station that is still being heard fades out on its own element while the new one loads on a spare.
    const separate = departingStation && active?.heard && !document.hidden;
    audio ??= (separate && takeAudio()) || mobileAudio;
    mobileAudio = audio;
  }
  audio ??= next ? standby.audio : new Audio();
  releaseAudio(departingStation);
  // Unless this station is ready, whatever is still loading for the others has to make way.
  if (tuningStation && !(nearby && audio.readyState >= 2)) releasePreviews(previewLoading);
  if (next && !nearby && !returningAudio) standby = standby.following;
  else if (standby?.track === track) releaseStandby();
  const listeners = new AbortController();
  const listen = (event, handler) => audio.addEventListener(event, handler, { signal: listeners.signal });
  const request = {
    station, audio, track, rotation, entry, failures, listeners, started, progressAt: started, tuningMuted: tuningStation,
    resumeAt,
    checkAt: 0, lastPosition: 0, playRequested: false, played: false, failed: false
  };
  active = request;
  audio.playbackRate = 1;
  const waitForDeparture = departing?.audio === audio;
  if (audio === mobileAudio && !waitForDeparture) audio.muted = tuningStation || (resumeAt ?? entry.offset) >= 0.5;
  if (!waitForDeparture) applyPlaybackVolume(request);
  const label = labelAt(track, entry.offset);
  displayLabel(label);
  updateMediaSession(label);
  ui.retry.hidden = true;
  displayStatus(notice ? 'Signal lost' : !tuningStation ? 'Buffering' : fresh ? 'Retuning' : 'Tuning');

  function preparePlayback() {
    if (active !== request || request.failed || request.preparedAt !== undefined) return;
    if (audio.seeking) return;
    let startAt = resumeAt;
    if (startAt === undefined) {
      const current = selection(station, Date.now(), startedAt);
      if (!sameSlot(current, entry)) {
        startAudio(station, current, { failures, started });
        return;
      }
      startAt = current.offset;
      // Starting where the preview is beats loading another part of the recording.
      if (nearby && audio.readyState >= 2 && audio.currentTime > 0 &&
        Math.abs(current.offset - audio.currentTime) <= previewMaximumLag) startAt = audio.currentTime;
    }
    if (Number.isFinite(audio.duration) && startAt >= audio.duration - 0.15) {
      playbackError(request);
      return;
    }
    try { if (Math.abs(audio.currentTime - startAt) > 0.20) audio.currentTime = startAt; }
    catch { playbackError(request); return; }
    request.preparedAt = request.loadingSince = performance.now();
    request.startAt = request.loadedFrom = startAt;
    startWhenBuffered();
  }

  function playFailed(error) {
    if (active !== request) return;
    const refused = error.name === 'NotAllowedError';
    if (refused && ios && audio !== firstMobileAudio) {
      // This iPhone does not accept the spare elements, so go on with the one that was tapped first.
      sparesAllowed = false;
      releasePreviews();
      spareAudio = [];
      mobileAudio = firstMobileAudio;
      startAudio(station, selection(station, Date.now(), startedAt), { failures, started });
      return;
    }
    if (request.playRequested) playbackError(request, { retryable: !refused });
  }

  function startWhenBuffered() {
    if (active !== request || request.failed || request.playRequested ||
      request.preparedAt === undefined || audio.seeking || audio.readyState < 3 ||
      audio.currentTime < request.startAt - 0.25 ||
      // The iOS element is already running, so it moves on from the start point while it buffers.
      (audio.paused && audio.currentTime > request.startAt + 0.25)) return;

    const now = performance.now();
    const waited = now - request.preparedAt;
    // The next song on the same station starts right away. Everything else needs a reserve first.
    const handoff = !tuningStation && !fresh;
    const leadIn = handoff ? 0.25 : tuningLeadInSeconds;
    if (handoff ? !hasAudioAhead(audio, leadIn) && waited < handoffBufferWaitLimit : !canKeepPlaying(request)) return;
    request.playRequested = true;
    if (audio !== mobileAudio || audio.paused) {
      audio.play().catch(playFailed);
    } else {
      onPlaying();
    }
  }

  request.startWhenBuffered = startWhenBuffered;
  listen('progress', () => { request.dataAt = performance.now(); });
  listen('loadedmetadata', preparePlayback);
  listen('seeked', preparePlayback);
  for (const event of ['progress', 'loadedmetadata', 'seeked']) {
    listen(event, () => {
      if (active === request && !request.failed && !request.played)
        request.progressAt = performance.now();
    });
  }
  for (const event of ['seeked', 'progress', 'canplay', 'canplaythrough'])
    listen(event, startWhenBuffered);
  function onPlaying() {
    if (active !== request || request.failed || !request.playRequested || audio.seeking) return;
    request.waiting = false;
    if (!request.played) {
      request.progressAt = performance.now();
      request.lastPosition = audio.currentTime;
      request.firstPosition = audio.currentTime;
    }
    request.played = true;
    if (tuningStation) {
      primeStation(request);
      return;
    }
    markOnAir(request);
  }
  listen('playing', onPlaying);
  listen('waiting', () => {
    if (active !== request || request.failed) return;
    request.waiting = true;
    request.waitingPosition = audio.currentTime;
    suspendLookahead();
    if (tuningStation) {
      request.primeAt = undefined;
      return;
    }
    displayStatus('Buffering');
    if (request.heard) holdForReserve(request);
  });
  listen('timeupdate', () => {
    if (active !== request || request.failed) return;
    // A seek or interruption can resume audio without another playing event.
    if ((!request.played || request.waiting) && request.playRequested &&
      !audio.paused && !audio.seeking && audio.readyState >= 3 &&
      audio.currentTime > (request.waitingPosition ?? request.startAt) + 0.025) onPlaying();
    if (request.played) updateBroadcast();
  });
  listen('ended', () => {
    if (active !== request || request.failed) return;
    if (!request.heard) {
      updateBroadcast();
      return;
    }
    const scheduledLength = (track.end - track.start) / 1000;
    if (audio.currentTime < Math.max(audio.duration - 0.5, scheduledLength - 1)) {
      playbackError(request);
      return;
    }
    startFollowing(station, request);
  });
  listen('error', () => {
    if (active !== request) return;
    console.warn('Station audio failed', audio.error?.code, audio.error?.message, track.url);
    playbackError(request);
  });
  audio.preload = 'auto';
  if (returningAudio || next || nearby) {
    if (audio.readyState >= 1) preparePlayback();
    // On an iPhone this has to happen during the tap.
    if (ios && audio.paused) audio.play().catch(playFailed);
  } else {
    const load = () => {
      if (active !== request) return;
      loadAudio(audio, track, fresh);
      if (ios) audio.play().catch(playFailed);
    };
    if (waitForDeparture) departing.loadNext = load;
    else load();
  }
}

function startFollowing(station, request) {
  const following = selection(station, request.entry.endsAt, startedAt, false);
  startAudio(station, following, { resumeAt: following.track.from });
}

function retryAudio(station, request) {
  if (!tuningStation && request.failures === 0 && !request.audio.ended &&
    (request.heard || request.resumeAt !== undefined)) {
    const resumeAt = request.heard ? request.lastPosition : request.resumeAt;
    startAudio(station, request.entry, { failures: 1, resumeAt });
    return;
  }
  const slot = selection(station, Date.now(), startedAt);
  startAudio(station, slot, { failures: sameSlot(slot, request.entry) ? Math.min(4, request.failures + 1) : 0 });
}

function checkProgress(now) {
  const request = active;
  const position = request.audio.currentTime;
  if (request.heard && Math.abs(position - request.lastPosition) > 0.02) {
    request.lastPosition = position;
    request.progressAt = now;
    return;
  }
  if (request.checking || now < request.checkAt) return;
  const limit = request.heard ? stallTimeout : signalTimeouts[Math.min(request.failures, signalTimeouts.length - 1)];
  const waited = now - (request.heard ? request.progressAt : request.started);
  if (waited < limit || (receivingData(request, now) && waited < slowSignalLimit)) return;
  checkConnection(request);
}

function receivingData(request, now) {
  return now - (request.dataAt ?? request.started) < signalQuietTime;
}

// Nothing has arrived for a while. Decide between more patience and a new request.
async function checkConnection(request) {
  const { audio } = request;
  const askedAt = performance.now();
  const lastProgress = request.progressAt;
  const { heard } = request;
  request.checking = true;
  let responseMs = Infinity;
  const [answers, online] = await Promise.all([
    responds(playingStation().source.address).then(answered => {
      if (answered) responseMs = performance.now() - askedAt;
      return answered;
    }),
    siteReachable()
  ]);
  if (active !== request || request.failed) return;
  request.checking = false;
  const now = performance.now();
  // Sound or data turned up in the meantime.
  if (request.heard !== heard || request.progressAt !== lastProgress || request.dataAt > askedAt) return;
  let patience = 0;
  if (!answers && !online) patience = offlinePatience;
  else if (answers && audio.readyState === 0 && (request.track.cues || responseMs >= laggyResponseMs))
    patience = Math.max(indexPatience[Math.min(request.failures, indexPatience.length - 1)],
      Math.min(45000, request.rotation.duration / 1000 * indexPatiencePerSecond));
  if (now - (heard ? request.progressAt : request.started) < patience) {
    request.checkAt = now + connectionRecheckMs;
    return;
  }
  playbackError(request, { timedOut: true, sourceSilent: !answers });
}

function prepareLiveTune(station, request, now) {
  if (!tuningStation || request.heard) return;
  const remaining = request.entry.endsAt - now;
  const monotonicNow = performance.now();
  if (!ios && request.failures === 0 && !request.boundaryTrack && remaining <= boundaryPreloadLeadMs &&
    monotonicNow - request.started >= boundaryPreloadDelayMs) {
    const { track } = selection(station, request.entry.endsAt, startedAt, false);
    request.boundaryTrack = track;
    if (standby?.track !== track) {
      releaseStandby();
      standby = preloadRecording(track);
    }
  }
}

// Closes a small gap to the broadcast clock by playing slightly faster or slower.
function followBroadcast({ audio, entry, track }, now) {
  const expected = track.from + (now - entry.endsAt + track.end - track.start) / 1000;
  const drift = expected - audio.currentTime;
  // A larger gap stays, because closing it would take minutes at the wrong speed.
  const rate = Math.abs(drift) < 0.20 || Math.abs(drift) > 5 ? 1 : 1 + Math.max(-0.04, Math.min(0.04, Math.round(drift * 6) / 100));
  if (!audio.seeking && audio.playbackRate !== rate) audio.playbackRate = rate;
}

function updateBroadcast(retry = false, departingStation) {
  const station = playingStation();
  if (!station) return;
  const now = Date.now();
  if (recentStation && (now >= recentStation.expiresAt || recentStation.audio.error ||
    recentStation.audio.networkState === networkLoading)) releaseRecentStation();
  const slot = selection(station, now, startedAt);
  // Keep the current recording intact once listening has started. The wall clock is used when tuning in.
  const listening = powered && active && !departingStation && (active.heard || active.resumeAt !== undefined);
  const position = listening ? active.track.start / 1000 - active.track.from + (active.preparedAt === undefined ?
    active.resumeAt ?? active.track.from : active.audio.currentTime) : slot.position;
  const clock = formatTime(position);
  if (ui.position.textContent !== clock) ui.position.textContent = clock;
  const programme = (listening ? active.rotation : slot.rotation).label;
  if (ui.program.textContent !== programme) {
    ui.program.hidden = !programme;
    ui.program.textContent = programme;
  }
  if (!powered) return;

  if (!active || departingStation) {
    startAudio(station, slot, { departingStation });
  } else if (retry) {
    retryAudio(station, active);
  } else if (!listening && !sameSlot(slot, active.entry) && (!active.failed || active.retryAt !== undefined)) {
    startAudio(station, slot);
  } else if (active.heard && !active.failed && active.track.cues && secondsLeft(active) <= 0) {
    // The recording itself goes on, so no ended event marks the end of this part.
    startFollowing(station, active);
  } else {
    const monotonicNow = performance.now();
    if (active.track.cues) {
      const label = labelAt(active.track, listening && active.preparedAt !== undefined ?
        active.audio.currentTime : slot.offset);
      if (displayLabel(label)) updateMediaSession(label);
    }
    if (active.failed) {
      if (active.retryAt !== undefined && monotonicNow >= active.retryAt) retryAudio(station, active);
    } else if (!active.audio.ended) {
      prepareLiveTune(station, active, now);
      if (!active.playRequested) active.startWhenBuffered();
      if (active.held) releaseHold(active);
      checkProgress(monotonicNow);
      if (!tuningStation && active.played && !active.failed && !active.held) {
        if (!fixedSpeed) followBroadcast(active, now);
        preloadNext(station, active);
      }
    }
  }
}

function tuneAway(departingStation) {
  if (powered) enableTuningNoise();
  const alreadySeeking = noiseSources && !active?.heard;
  updateBroadcast(false, departingStation);
  // Another press while still in the fuzz moves the dial past one more station.
  if (alreadySeeking && noiseSources && noiseStopTimer === undefined) {
    fuzzUntil = Math.max(fuzzUntil, performance.now() + minimumFuzzMs);
    if (!departing) schedulePass(0);
  }
}

function seek(direction) {
  if (stations.length < 2) return;
  const departingStation = currentStation();
  index = (index + direction + stations.length) % stations.length;
  if (unstarred) {
    const station = currentStation();
    removeFavorite(unstarred);
    unstarred = undefined;
    index = stations.indexOf(station);
    displayGame();
    updateControls();
  }
  seekDirection = direction;
  changedStationAt = performance.now();
  seekHover = undefined;
  tuningStation = powered;
  releaseStandby();
  displayStation();
  saveSettings();
  tuneAway(departingStation);
}

function selectGame(next) {
  if (!next || next === game) return;
  const departingStation = currentStation();
  // An empty favorites list has nothing to play. The sound comes back with the next game.
  if (powered && !next.stations.length) {
    togglePower();
    resumeFromEmpty = true;
  }
  game.index = index;
  if (unstarred) {
    removeFavorite(unstarred);
    unstarred = undefined;
  }
  // A station that is also in the next list plays on without retuning.
  const shared = next.stations.indexOf(departingStation);
  if (shared >= 0) next.index = shared;
  game = next;
  ({ stations, index } = game);
  seekDirection = 1;
  changedStationAt = performance.now();
  seekHover = undefined;
  if (shared < 0) {
    tuningStation = powered;
    releaseStandby();
  }
  if (!powered) {
    displayStatus('Radio off');
    displayTrack();
  }
  displayGame();
  displayStation();
  updateControls();
  saveSettings();
  if (resumeFromEmpty && stations.length) {
    resumeFromEmpty = false;
    togglePower();
  } else {
    if (shared < 0) tuneAway(departingStation);
    else updateBroadcast();
  }
  document.dispatchEvent(new Event('radiogamechange'));
}

function changeVolume(direction) {
  volume = Math.max(0, Math.min(100, volume + direction * 5));
  if (active) applyPlaybackVolume(active);
  setNoiseLevel();
  saveSettings();
  updateControls();
}

function togglePower() {
  if (stations.length === 0) return;
  hasUsedPower = true;
  powered = !powered;
  tuningStation = powered;
  if (navigator.audioSession) {
    try { navigator.audioSession.type = powered ? 'playback' : 'auto'; } catch {}
  }
  if (powered) {
    // Pick the source again on every power-on.
    tunedStation = undefined;
    displaySource();
    enableTuningNoise();
    updateBroadcast();
  }
  else {
    seekHover = undefined;
    releaseAudio();
    finishDeparture();
    releaseStandby();
    releasePreviews();
    releaseRecentStation();
    displayTrack();
    updateMediaSession();
    ui.retry.hidden = true;
    displayStatus('Radio off');
  }
  updateControls();
}

for (const [button, direction] of [[ui.prev, -1], [ui.next, 1]]) {
  button.addEventListener('pointerenter', event => {
    if (powered && event.pointerType === 'mouse') seekHover = { direction, enteredAt: performance.now() };
  });
  button.addEventListener('pointerleave', () => {
    if (seekHover?.direction === direction) seekHover = undefined;
  });
  button.addEventListener('click', () => seek(direction));
}
for (const button of gameButtons) {
  const choice = games.find(entry => entry.id === button.dataset.game);
  button.disabled = choice !== favorites && !choice?.stations.length;
  button.addEventListener('click', () => selectGame(choice));
}
ui.quieter.addEventListener('click', () => changeVolume(-1));
ui.louder.addEventListener('click', () => changeVolume(1));
ui.power.addEventListener('click', togglePower);
ui.favorite.addEventListener('click', toggleFavorite);
ui.retry.addEventListener('click', () => updateBroadcast(true));
window.addEventListener('online', () => { if (powered && active?.failed) updateBroadcast(true); });
ui['station-logo'].addEventListener('error', () => { ui['station-logo'].hidden = true; });
document.addEventListener('visibilitychange', () => {
  finishPlaybackFade();
  if (document.hidden) {
    finishDeparture();
    setTuningNoise(false, 60);
    releasePreviews();
  }
  updateBroadcast();
  if (!document.hidden && powered && active?.heard && active.audio.paused && !active.held && !active.audio.ended && !active.failed)
    updateBroadcast(true);
});
function setMediaActions(actions) {
  if (!mediaSession) return;
  for (const [action, handler] of Object.entries(actions)) {
    try { mediaSession.setActionHandler(action, handler); } catch {}
  }
}

function setRadioMediaActions() {
  setMediaActions({
    play: () => {
      if (!powered) togglePower();
      else if (active?.failed) updateBroadcast(true);
      else if (active?.audio.paused) {
        updateBroadcast();
        if (!active?.held) active?.audio.play().catch(() => {});
      }
    },
    pause: () => { if (powered) togglePower(); },
    stop: () => { if (powered) togglePower(); },
    previoustrack: () => seek(-1),
    nexttrack: () => seek(1)
  });
}
setRadioMediaActions();

window.radioDeck = {
  setActive(selected) {
    radioDeckActive = selected;
    if (selected) {
      setRadioMediaActions();
      if (resumeRadio && !stations.length) resumeFromEmpty = true;
      else if (resumeRadio) togglePower();
      else updateMediaSession();
    } else {
      resumeRadio = powered;
      if (powered) togglePower();
      else releasePreviews();
    }
  },
  get volume() { return volume; },
  get hasPodcasts() { return game.id === 'vi'; },
  changeVolume,
  setMediaActions
};
if (window.ResizeObserver) {
  new window.ResizeObserver(fitMarquee).observe(ui['track-marquee']);
}
reducedMotion?.addEventListener('change', fitMarquee);
document.addEventListener('keydown', event => {
  if (!radioDeckActive || event.altKey || event.ctrlKey || event.metaKey) return;
  const actions = {
    ArrowLeft: () => seek(-1),
    ArrowRight: () => seek(1),
    '-': () => changeVolume(-1),
    '+': () => changeVolume(1)
  };
  if (Object.hasOwn(actions, event.key)) {
    event.preventDefault();
    actions[event.key]();
  }
});

// No zooming. iPhones ignore the viewport setting, so pinches are also cancelled here.
const blockZoom = event => { if (event.cancelable) event.preventDefault(); };
for (const type of ['gesturestart', 'gesturechange']) document.addEventListener(type, blockZoom, { passive: false });
document.addEventListener('touchmove', event => { if (event.touches.length > 1) blockZoom(event); }, { passive: false });
document.addEventListener('wheel', event => { if (event.ctrlKey) blockZoom(event); }, { passive: false });

displayStatus('Radio off');
displayGame();
displayStation();
updateControls();
updateBroadcast();
saveSettings();
if (ios) document.addEventListener('click', unlockSpareAudio, { once: true, capture: true });
enableStreamingWorker()
  .catch(error => console.warn('Streaming service worker unavailable', error))
  .then(() => {
    updatePreviews();
    setInterval(updatePreviews, 250);
  });
setInterval(updateBroadcast, 250);
