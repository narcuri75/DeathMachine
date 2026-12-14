'use strict';

const library = 'https://leonidapedia.wiki/';
const desktopAudio = window.radioDesktopAudio;
const storageKey = desktopAudio ? 'gta6-radio-settings' : 'gta6-radio-html-settings';
const { epoch: startedAt, prepare, selection, sameSlot } = window.RadioSchedule;
const ui = Object.fromEntries([
  'status', 'channel', 'station', 'station-logo', 'needle', 'position', 'program', 'level', 'prev', 'next',
  'power', 'quieter', 'louder', 'retry', 'source', 'track-marquee', 'marquee-strip', 'track-text', 'track-repeat'
].map(id => [id, document.getElementById(id)]));

const stations = (window.radioStations || []).map(station => prepare(station, library))
  .filter(station => station.regular.duration > 0);
const dialTicks = stations.map((_, position) => {
  const tick = document.createElement('span');
  tick.className = 'dial-tick';
  tick.style.left = stations.length > 1 ? (position * 100 / (stations.length - 1)) + '%' : '0%';
  return tick;
});
ui.needle.before(...dialTicks);

let saved;
try { saved = JSON.parse(localStorage.getItem(storageKey)); } catch {}
const defaults = window.radioDefaults || {};
// Keep one user-authorized native media element across recordings on iOS.
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const mobileAudio = ios ? new Audio() : undefined;
const mediaSession = navigator.mediaSession;
let index = Math.max(0, stations.findIndex(station => station.id === (saved?.station || defaults.station)));
let volume = saved?.volume ?? defaults.volume ?? 55;
volume = Number.isFinite(volume) ? Math.max(0, Math.min(100, volume)) : 55;
let powered = false;
let radioDeckActive = true;
let resumeRadio = false;
let hasUsedPower = false;
let tuningStation = false;
let active;
let standby;
let warmStation;
let alternateWarmStation;
let recentStation;
let seekDirection = 1;
let seekHover;
let noise;
let noiseTimer;
let noiseStopTimer;
let noiseSource;
let marqueeAnimation;
const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
const preloadWindow = 30;
const preloadHeadroom = 6;
const shortRecordingLimit = 6;
const nearbyHeadroom = 8;
const alternateHeadroom = 12;
const seekHoverDelayMs = 150;
const minimumPreloadHeadroom = 3;
const networkIdle = 1;
const networkLoading = 2;
const startupTimeout = 7000;
const tuningIdleTimeout = 11000;
const tuningDeadline = 35000;
const stallTimeout = 4500;
const crossfadeMs = 120;
const tuningLeadInSeconds = 3;
const fastTuningLeadInSeconds = 1.6;
const handoffBufferWaitLimit = 2000;
const recentStationLifetime = 30000;
const initialMetadataLifetime = 15000;
const nearbySeekRetargetDistance = 10;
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

function saveSettings() {
  try {
    localStorage.setItem(storageKey, JSON.stringify({ station: currentStation()?.id, volume }));
  } catch {}
}

function pad(value) { return String(value).padStart(2, '0'); }

function formatTime(position) {
  const seconds = Math.floor(position);
  const hours = Math.floor(seconds / 3600);
  return (hours ? hours + ':' : '') + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60);
}

function enableTuningNoise() {
  try {
    if (!noise && window.AudioContext) {
      const context = new window.AudioContext();
      const buffer = context.createBuffer(1, context.sampleRate * 2, context.sampleRate);
      const samples = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
      const filter = context.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = 1750;
      filter.Q.value = 0.7;
      const gain = context.createGain();
      gain.gain.value = 0;
      filter.connect(gain);
      gain.connect(context.destination);
      noise = { context, buffer, filter, gain };
    }
    noise?.context.resume().catch(() => {});
  } catch {
    // Playback still works when the audio device cannot create a second output stream.
  }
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
  if (!noise || !noiseSource || noiseStopTimer !== undefined) return;
  const gain = noise.gain.gain;
  const now = noise.context.currentTime;
  holdNoiseGain(gain, now);
  gain.setTargetAtTime(volume / 100 * 0.20, now, 0.02);
}

function clearPlaybackFade(request) {
  clearInterval(request.fadeTimer);
  request.fadeTimer = undefined;
  request.fadeStartedAt = undefined;
}

function applyPlaybackVolume(request) {
  const level = request.tuningMuted ? 0 : request.fadeStartedAt === undefined ? 1 :
    Math.min(1, (performance.now() - request.fadeStartedAt) / crossfadeMs);
  request.audio.volume = volume / 100 * level;
  if (level === 1 && request.fadeTimer !== undefined) clearPlaybackFade(request);
}

function holdPlaybackForNoise() {
  if (!active) return;
  clearPlaybackFade(active);
  active.tuningMuted = true;
  applyPlaybackVolume(active);
}

function fadeInPlayback(request) {
  if (noiseSource && noiseStopTimer === undefined && noise.context.state === 'running' && volume > 0) {
    clearPlaybackFade(request);
    request.fadeStartedAt = performance.now();
    request.fadeTimer = setInterval(() => applyPlaybackVolume(request), 12);
  }
  request.tuningMuted = false;
  applyPlaybackVolume(request);
}

function setTuningNoise(wanted, fadeMs) {
  wanted = wanted && !document.hidden;
  if (!noise) return;
  if (wanted) {
    clearTimeout(noiseStopTimer);
    noiseStopTimer = undefined;
    if (noiseSource) {
      holdPlaybackForNoise();
      setNoiseLevel();
    } else if (noiseTimer === undefined) {
      noiseTimer = setTimeout(() => {
        noiseTimer = undefined;
        noiseSource = noise.context.createBufferSource();
        noiseSource.buffer = noise.buffer;
        noiseSource.loop = true;
        noiseSource.connect(noise.filter);
        holdPlaybackForNoise();
        noiseSource.start();
        setNoiseLevel();
      }, 150);
    }
  } else {
    clearTimeout(noiseTimer);
    noiseTimer = undefined;
    if (noiseSource && noiseStopTimer === undefined) {
      const gain = noise.gain.gain;
      const now = noise.context.currentTime;
      holdNoiseGain(gain, now);
      gain.linearRampToValueAtTime(0, now + fadeMs / 1000);
      noiseStopTimer = setTimeout(() => {
        noiseStopTimer = undefined;
        noiseSource.stop();
        noiseSource.disconnect();
        noiseSource = undefined;
      }, fadeMs + 25);
    }
  }
}

function displayStatus(message, live = false) {
  ui.status.textContent = message;
  ui.status.parentElement.dataset.live = String(live);
  setTuningNoise(powered && tuningStation && (message === 'Tuning' || message === 'Buffering'),
    live ? crossfadeMs : 60);
}

function updateControls() {
  ui.level.textContent = 'VOL ' + pad(volume);
  ui.power.disabled = stations.length === 0;
  ui.power.setAttribute('aria-pressed', String(powered));
  ui.prev.disabled = ui.next.disabled = stations.length < 2;
  ui.quieter.disabled = volume === 0;
  ui.louder.disabled = volume === 100;
}

function displayStation() {
  const station = currentStation();
  if (!station) {
    displayStatus('No stations found');
    return;
  }
  ui.station.textContent = station.name;
  ui.channel.textContent = pad(index + 1) + ' / ' + pad(stations.length);
  ui.needle.style.left = dialTicks[index].style.left;
  ui.source.href = library + 'radio/' + station.slug;
  const logo = ui['station-logo'];
  logo.hidden = !station.logo;
  if (station.logo) logo.src = new URL(station.logo, library).href;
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

function displayTrack(track) {
  const label = track?.label || '';
  const viewport = ui['track-marquee'];
  const text = ui['track-text'];
  if (text.textContent === label) return;
  text.textContent = label;
  ui['track-repeat'].textContent = label;
  viewport.title = label;
  fitMarquee();
}

function updateMediaSession(track) {
  if (!mediaSession) return;
  if (track && window.MediaMetadata) {
    mediaSession.metadata = new MediaMetadata({ title: track.label || currentStation().name, artist: currentStation().name });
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
}

function releaseAudio(station) {
  if (!active) return;
  const request = active;
  active = undefined;
  clearPlaybackFade(request);
  clearInterval(request.primeTimer);
  request.listeners.abort();
  const { audio } = request;
  if (audio === mobileAudio && powered) return;
  if (station && request.heard && !request.failed && !audio.error && !audio.ended &&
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

function releaseWarmStation() {
  if (!warmStation) return;
  const audio = warmStation.audio;
  warmStation = undefined;
  unloadAudio(audio);
}

function releaseAlternateWarmStation() {
  if (!alternateWarmStation) return;
  const { audio } = alternateWarmStation;
  alternateWarmStation = undefined;
  unloadAudio(audio);
}

function stationMatches(preview, station, entry) {
  return preview?.station === station && sameSlot(preview.entry, entry);
}

function createStationPreview(station, entry, expiresAt) {
  const audio = new Audio();
  audio.preload = 'metadata';
  loadAudio(audio, entry.track);
  return { station, entry, audio, expiresAt };
}

function preloadStationMetadata(station, entry, expiresAt) {
  releaseWarmStation();
  warmStation = createStationPreview(station, entry, expiresAt);
}

function preloadInitialStation() {
  if (!radioDeckActive || ios || hasUsedPower || document.hidden || navigator.connection?.saveData) return;
  const station = currentStation();
  if (!station) return;
  const now = Date.now();
  const entry = selection(station, now, startedAt, false);
  if (warmStation?.station === station && sameSlot(warmStation.entry, entry) && !warmStation.audio.error) return;
  preloadStationMetadata(station, entry, now + initialMetadataLifetime);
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

function releaseLoadingStationPreviews() {
  if (warmStation?.audio.networkState === networkLoading) releaseWarmStation();
  if (alternateWarmStation?.audio.networkState === networkLoading) releaseAlternateWarmStation();
}

function suspendLookahead() {
  releaseLoadingStationPreviews();
  if (standby?.audio.networkState === networkLoading) releaseStandby();
  else if (standby?.following?.audio.networkState === networkLoading) releaseFollowing();
}

function preloadRecording(track) {
  const audio = new Audio();
  audio.preload = 'auto';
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
  releaseLoadingStationPreviews();
  standby.following = preloadRecording(track);
}

function preloadNext(station, request) {
  if (ios) return;
  const { audio, track } = request;
  const duration = Number.isFinite(audio.duration) ? audio.duration : (track.end - track.start) / 1000;
  const remaining = duration - audio.currentTime;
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
  releaseLoadingStationPreviews();
  releaseStandby();
  standby = preloadRecording(next.track);
}

function preloadAlternateStation(direction) {
  const station = stations[(index - direction + stations.length) % stations.length];
  const entry = selection(station, Date.now(), startedAt, false);
  if (stationMatches(alternateWarmStation, station, entry) || canReuseRecentStation(station, entry)) return;
  releaseAlternateWarmStation();
  alternateWarmStation = createStationPreview(station, entry);
}

function preloadNearby(request) {
  if (ios || document.hidden) return;
  const { audio } = request;
  const ahead = bufferedAhead(audio);
  if (ahead < minimumPreloadHeadroom) {
    releaseLoadingStationPreviews();
    return;
  }
  if (audio.networkState === networkLoading && warmStation?.audio.networkState === networkLoading &&
    alternateWarmStation?.audio.networkState === networkLoading) releaseAlternateWarmStation();
  if (stations.length < 2 || audio.readyState < 3 || audio.currentTime - request.firstPosition < 0.2 ||
    ahead < preloadHeadroom || audio.duration - audio.currentTime < preloadWindow ||
    standby?.following?.audio.networkState === networkLoading ||
    (standby && !standby.audio.error &&
      (standby.audio.readyState < 3 || standby.audio.networkState === networkLoading))) return;

  const direction = seekHover && performance.now() - seekHover.enteredAt >= seekHoverDelayMs ?
    seekHover.direction : seekDirection;
  const station = stations[(index + direction + stations.length) % stations.length];
  const entry = selection(station, Date.now(), startedAt, false);
  if (canReuseRecentStation(station, entry)) return;
  if (stationMatches(alternateWarmStation, station, entry) && !alternateWarmStation.audio.error) {
    if (warmStation?.audio.networkState === networkLoading) releaseWarmStation();
    [warmStation, alternateWarmStation] = [alternateWarmStation, warmStation];
  }
  if (stationMatches(warmStation, station, entry)) {
    const candidate = warmStation;
    const upcoming = candidate.audio;
    if (!candidate.preloadStarted && upcoming.readyState >= 1 && ahead >= nearbyHeadroom) {
      if (alternateWarmStation?.audio.networkState === networkLoading) releaseAlternateWarmStation();
      candidate.preloadStarted = true;
      upcoming.preload = 'auto';
      if (entry.offset > 0.25 && entry.offset < upcoming.duration - 0.15) {
        try { upcoming.currentTime = entry.offset; }
        catch { releaseWarmStation(); }
      }
    } else if (stations.length > 2 && ahead >= alternateHeadroom && !document.hidden &&
      !navigator.connection?.saveData && !upcoming.error && upcoming.readyState >= 3 &&
      (upcoming.networkState === networkIdle || audio.networkState === networkIdle)) {
      preloadAlternateStation(direction);
    }
    return;
  }

  if (alternateWarmStation?.audio.networkState === networkLoading ||
    alternateWarmStation?.station === station) releaseAlternateWarmStation();
  preloadStationMetadata(station, entry);
}

function playbackError(request, retryable = true) {
  if (active !== request || request.failed) return;
  request.failed = true;
  const delay = request.failures === 0 ? 350 : Math.min(15000, 4000 * request.failures);
  if (retryable) request.retryAt = performance.now() + delay;
  clearPlaybackFade(request);
  clearInterval(request.primeTimer);
  request.audio.pause();
  suspendLookahead();
  ui.retry.hidden = retryable && request.failures === 0;
  displayStatus(ui.retry.hidden ? 'Buffering' : 'Signal lost');
}

function markOnAir(request) {
  request.heard = true;
  request.failures = 0;
  fadeInPlayback(request);
  if (request.audio === mobileAudio) mobileAudio.muted = false;
  tuningStation = false;
  displayStatus('On air', true);
}

function bufferedAhead(audio, position = audio.currentTime) {
  for (let i = 0; i < audio.buffered.length; i++) {
    if (audio.buffered.start(i) <= position + 0.025 && audio.buffered.end(i) > position)
      return audio.buffered.end(i) - position;
  }
  return 0;
}

function hasAudioAhead(audio, seconds, position = audio.currentTime) {
  const remaining = Number.isFinite(audio.duration) ? audio.duration - position : Infinity;
  return remaining > 0 && bufferedAhead(audio, position) >= Math.max(0, Math.min(seconds, remaining) - 0.04);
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
    if (prepareLiveTune(currentStation(), request, broadcastTime)) return;
    if (audio.paused || audio.ended || audio.seeking || audio.readyState < 3 ||
      !hasAudioAhead(audio, request.primeHeadroom)) {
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

    clearInterval(request.primeTimer);
    request.primeTimer = undefined;
    markOnAir(request);
  }

  request.primeTimer = setInterval(check, 30);
  check();
}

function startAudio(station, entry, { failures = 0, departingStation, deadline } = {}) {
  const { track, rotation } = entry;
  const fresh = failures > 0;
  let returningAudio;
  if (!ios && !fresh && tuningStation && recentStation?.station === station) {
    if (canReuseRecentStation(station, entry)) {
      returningAudio = recentStation.audio;
      recentStation = undefined;
    } else {
      releaseRecentStation();
    }
  }
  releaseAudio(departingStation);
  const nearby = tuningStation && !fresh && !returningAudio && [warmStation, alternateWarmStation]
    .find(preview => stationMatches(preview, station, entry) && !preview.audio.error);
  const nearbySeekPending = nearby?.preloadStarted && nearby.audio.seeking;
  const next = !fresh && standby?.track === track && !standby.audio.error;
  const audio = mobileAudio ?? returningAudio ?? nearby?.audio ?? (next ? standby.audio : new Audio());
  if (tuningStation) {
    if (nearby && nearby === warmStation) warmStation = undefined;
    else releaseWarmStation();
    if (nearby && nearby === alternateWarmStation) alternateWarmStation = undefined;
    else releaseAlternateWarmStation();
  }
  if (next && !nearby && !returningAudio) standby = standby.following;
  else if (standby?.track === track) releaseStandby();
  const started = performance.now();
  const listeners = new AbortController();
  const listen = (event, handler) => audio.addEventListener(event, handler, { signal: listeners.signal });
  const request = {
    audio, track, rotation, entry, failures, listeners, started, progressAt: started, tuningMuted: tuningStation,
    deadline: deadline ?? started + tuningDeadline,
    lastPosition: 0, playRequested: false, played: false, failed: false
  };
  active = request;
  audio.playbackRate = 1;
  if (audio === mobileAudio) audio.muted = tuningStation || entry.offset >= 0.5;
  applyPlaybackVolume(request);
  displayTrack(track);
  updateMediaSession(track);
  ui.retry.hidden = true;
  displayStatus(tuningStation ? 'Tuning' : 'Buffering');

  function preparePlayback() {
    if (active !== request || request.failed || request.preparedAt !== undefined) return;
    if (audio.seeking) {
      if (!nearbySeekPending) return;
      const destinationBuffered = hasAudioAhead(audio, tuningLeadInSeconds, entry.offset) && bufferedAhead(audio) === 0;
      const preloadIsStale = Math.abs(audio.currentTime - entry.offset) >= nearbySeekRetargetDistance;
      if (!destinationBuffered && !preloadIsStale) return;
    }
    const current = selection(station, Date.now(), startedAt);
    if (!sameSlot(current, entry)) {
      startAudio(station, current, { deadline: request.deadline });
      return;
    }
    // A pending preload may already cover the requested offset when its seek settles.
    const startAt = nearbySeekPending ? entry.offset : current.offset;
    if (Number.isFinite(audio.duration) && startAt >= audio.duration - 0.15) {
      playbackError(request);
      return;
    }
    try { if (Math.abs(audio.currentTime - startAt) > 0.20) audio.currentTime = startAt; }
    catch { playbackError(request); return; }
    request.preparedAt = performance.now();
    request.startAt = startAt;
    startWhenBuffered();
  }

  function startWhenBuffered() {
    if (active !== request || request.failed || request.playRequested ||
      request.preparedAt === undefined || audio.seeking || audio.readyState < 3 ||
      Math.abs(audio.currentTime - request.startAt) > 0.25) return;

    const now = performance.now();
    const waited = now - request.preparedAt;
    const fast = tuningStation && audio.readyState === 4 && now - request.started < 400;
    const leadIn = tuningStation ? (fast ? fastTuningLeadInSeconds : tuningLeadInSeconds) : fresh ? 0.9 : 0.25;
    if (!request.aligned && !ios) {
      const current = selection(station, Date.now(), startedAt, false);
      if (sameSlot(current, entry) && current.offset - audio.currentTime >= 0.5 &&
        hasAudioAhead(audio, leadIn, current.offset)) {
        request.aligned = true;
        request.startAt = current.offset;
        try { audio.currentTime = current.offset; }
        catch { playbackError(request); }
        return;
      }
    }
    if (!hasAudioAhead(audio, leadIn) &&
      (tuningStation || waited < handoffBufferWaitLimit)) return;
    request.primeHeadroom = fast ? 1.2 : 2.4;
    request.playRequested = true;
    if (audio !== mobileAudio || audio.paused) {
      audio.play().catch(error => playbackError(request, error.name !== 'NotAllowedError'));
    } else {
      onPlaying();
    }
  }

  request.startWhenBuffered = startWhenBuffered;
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
    if (!request.played) {
      request.progressAt = performance.now();
      request.lastPosition = audio.currentTime;
      request.firstPosition = audio.currentTime;
    }
    request.played = true;
    if (tuningStation && !ios) {
      primeStation(request);
      return;
    }
    markOnAir(request);
  }
  listen('playing', onPlaying);
  listen('waiting', () => {
    if (active !== request || request.failed) return;
    suspendLookahead();
    if (tuningStation) request.primeAt = undefined;
    else displayStatus('Buffering');
  });
  listen('timeupdate', () => {
    if (active === request && request.played && !request.failed) updateBroadcast();
  });
  listen('ended', () => {
    if (active !== request || request.failed) return;
    if (request.heard && audio.currentTime < audio.duration - 0.5) {
      playbackError(request);
      return;
    }
    updateBroadcast();
  });
  listen('error', () => {
    if (active !== request) return;
    console.warn('Station audio failed', audio.error?.code, audio.error?.message, track.url);
    playbackError(request);
  });
  audio.preload = 'auto';
  if (returningAudio || next || nearby) {
    if (audio.readyState >= 1) preparePlayback();
  } else {
    loadAudio(audio, track, fresh);
    if (audio === mobileAudio) audio.play().catch(() => {});
  }
}

function retryAudio(station, request) {
  const slot = selection(station, Date.now(), startedAt);
  startAudio(station, slot, { failures: sameSlot(slot, request.entry) ? Math.min(4, request.failures + 1) : 0 });
}

function checkProgress(now) {
  if ((tuningStation || !active.played) && now >= active.deadline) {
    playbackError(active);
    return;
  }
  const position = active.audio.currentTime;
  if (active.played && Math.abs(position - active.lastPosition) > 0.02) {
    active.lastPosition = position;
    active.progressAt = now;
  }
  const limit = active.played ? stallTimeout : tuningStation ? tuningIdleTimeout : startupTimeout;
  if (now - active.progressAt > limit)
    playbackError(active);
}

function prepareLiveTune(station, request, now) {
  if (!tuningStation || request.heard) return false;
  const remaining = request.entry.endsAt - now;
  const monotonicNow = performance.now();
  if (monotonicNow >= request.deadline) {
    playbackError(request);
    return true;
  }
  if (!ios && request.failures === 0 && !request.boundaryTrack && remaining <= boundaryPreloadLeadMs &&
    monotonicNow - request.started >= boundaryPreloadDelayMs) {
    const { track } = selection(station, request.entry.endsAt, startedAt, false);
    request.boundaryTrack = track;
    if (standby?.track !== track) {
      releaseStandby();
      standby = preloadRecording(track);
    }
  }
  return false;
}

function updateBroadcast(retry = false, departingStation) {
  const station = currentStation();
  if (!station) return;
  const now = Date.now();
  if (warmStation?.expiresAt <= now) releaseWarmStation();
  if (recentStation && (now >= recentStation.expiresAt || recentStation.audio.error ||
    recentStation.audio.networkState === networkLoading)) releaseRecentStation();
  const slot = selection(station, now, startedAt);
  const clock = formatTime(slot.position);
  if (ui.position.textContent !== clock) ui.position.textContent = clock;
  const programme = slot.rotation.label;
  if (ui.program.textContent !== programme) {
    ui.program.hidden = !programme;
    ui.program.textContent = programme;
  }
  if (!powered) return;

  if (!active || departingStation) {
    startAudio(station, slot, { departingStation });
  } else if (retry) {
    retryAudio(station, active);
  } else if (!sameSlot(slot, active.entry) && (!active.failed || active.retryAt !== undefined)) {
    startAudio(station, slot);
  } else {
    const monotonicNow = performance.now();
    if (active.failed) {
      if (active.retryAt !== undefined && monotonicNow >= active.retryAt) retryAudio(station, active);
    } else if (!prepareLiveTune(station, active, now) && !active.audio.ended) {
      if (!active.playRequested) active.startWhenBuffered();
      checkProgress(monotonicNow);
      if (!tuningStation && active.played && !active.failed) {
        const { audio } = active;
        const drift = slot.offset - audio.currentTime;
        const rate = Math.abs(drift) < 0.20 ? 1 : 1 + Math.max(-0.04, Math.min(0.04, Math.round(drift * 6) / 100));
        if (!audio.seeking && audio.playbackRate !== rate) audio.playbackRate = rate;
        preloadNext(station, active);
        preloadNearby(active);
      }
    }
  }
}

function seek(direction) {
  if (stations.length < 2) return;
  const departingStation = currentStation();
  index = (index + direction + stations.length) % stations.length;
  seekDirection = direction;
  seekHover = undefined;
  tuningStation = powered;
  releaseStandby();
  displayStation();
  saveSettings();
  updateBroadcast(false, departingStation);
  if (!powered) {
    releaseWarmStation();
    preloadInitialStation();
  }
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
    enableTuningNoise();
    updateBroadcast();
  }
  else {
    seekHover = undefined;
    releaseAudio();
    releaseStandby();
    releaseWarmStation();
    releaseAlternateWarmStation();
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
ui.quieter.addEventListener('click', () => changeVolume(-1));
ui.louder.addEventListener('click', () => changeVolume(1));
ui.power.addEventListener('click', togglePower);
ui.retry.addEventListener('click', () => updateBroadcast(true));
ui['station-logo'].addEventListener('error', () => { ui['station-logo'].hidden = true; });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    setTuningNoise(false, 60);
    releaseLoadingStationPreviews();
  }
  updateBroadcast();
  if (!document.hidden && powered && active?.heard && active.audio.paused && !active.audio.ended && !active.failed)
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
        active?.audio.play().catch(() => {});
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
      if (resumeRadio) togglePower();
      else {
        updateMediaSession();
        preloadInitialStation();
      }
    } else {
      resumeRadio = powered;
      if (powered) togglePower();
      else releaseWarmStation();
    }
  },
  get volume() { return volume; },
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

displayStatus('Radio off');
displayStation();
updateControls();
updateBroadcast();
saveSettings();
setInterval(updateBroadcast, 250);
enableStreamingWorker()
  .catch(error => console.warn('Streaming service worker unavailable', error))
  .then(preloadInitialStation);
