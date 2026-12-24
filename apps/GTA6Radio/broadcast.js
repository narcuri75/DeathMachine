'use strict';

window.RadioSchedule = (() => {
  const epoch = Date.UTC(2026, 11, 1);

  function rotation(recordings, baseUrl, label = '') {
    let duration = 0;
    const tracks = recordings.map(recording => {
      const start = duration;
      duration += Math.round(recording.seconds * 1000);
      return {
        url: new URL(recording.src, baseUrl).href, label: recording.label, cues: recording.cues,
        from: recording.from || 0, start, end: duration
      };
    });
    return { tracks, duration, label };
  }

  function prepare(station, baseUrl) {
    const programme = station.programming;
    station.regular = rotation(station.tracks, baseUrl);
    if (programme) {
      const recordings = key => programme[key].map(item => (
        typeof item === 'number' ? station.tracks[item] : item
      ));
      station.day = rotation(recordings('day'), baseUrl, 'Day program');
      station.night = rotation(recordings('night'), baseUrl, 'Night program');
    }
    return station;
  }

  function trackAt(rotation, position) {
    let first = 0;
    let last = rotation.tracks.length - 1;
    while (first < last) {
      const middle = Math.floor((first + last) / 2);
      if (position < rotation.tracks[middle].end) last = middle;
      else first = middle + 1;
    }
    return rotation.tracks[first];
  }

  function utcBlock(station, time) {
    const date = new Date(time);
    const { dawn, dusk } = station.programming;
    const boundary = (dayOffset, minute) => Date.UTC(
      date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + dayOffset,
      Math.floor(minute / 60), minute % 60
    );
    const minutes = date.getUTCHours() * 60 + date.getUTCMinutes();
    if (minutes < dawn)
      return { rotation: station.night, opensAt: boundary(-1, dusk), closesAt: boundary(0, dawn) };
    if (minutes < dusk)
      return { rotation: station.day, opensAt: boundary(0, dawn), closesAt: boundary(0, dusk) };
    return { rotation: station.night, opensAt: boundary(0, dusk), closesAt: boundary(1, dawn) };
  }

  function startBlock(station, epoch, beginsAt) {
    const { rotation, opensAt, closesAt } = utcBlock(station, beginsAt);
    const phase = Math.max(0, opensAt - epoch) % rotation.duration;
    const offset = trackAt(rotation, phase).start;
    const atClosing = (offset + closesAt - beginsAt) % rotation.duration;
    const lastTrack = trackAt(rotation, atClosing);
    // If the clock changes during a recording, the old programme owns that entire recording.
    const endsAt = closesAt + (atClosing === lastTrack.start ? 0 : lastTrack.end - atClosing);
    return { rotation, beginsAt, endsAt, offset, epoch };
  }

  function selection(station, time, epoch, remember = true) {
    const startsAt = Math.min(epoch, time);
    let block = station.block;
    if (!station.programming) {
      block = { rotation: station.regular, beginsAt: startsAt, offset: 0 };
    } else {
      if (!block || block.epoch !== startsAt || time < block.beginsAt)
        block = startBlock(station, startsAt, startsAt);
      while (time >= block.endsAt)
        block = startBlock(station, startsAt, block.endsAt);
      if (remember) station.block = block;
    }

    const { rotation } = block;
    const elapsed = block.offset + time - block.beginsAt;
    const cycle = Math.floor(elapsed / rotation.duration);
    const position = elapsed % rotation.duration;
    const track = trackAt(rotation, position);
    return {
      rotation, cycle, track, beginsAt: block.beginsAt, position: position / 1000,
      offset: track.from + (position - track.start) / 1000,
      endsAt: time + track.end - position
    };
  }

  // A long recording holds many songs, so its label depends on how far into it we are.
  function labelAt(track, offset) {
    if (!track.cues) return track.label;
    let label = '';
    for (const [start, title] of track.cues) {
      if (start > offset) break;
      label = title;
    }
    return label;
  }

  function sameSlot(left, right) {
    return left.beginsAt === right.beginsAt && left.cycle === right.cycle && left.track === right.track;
  }

  return { epoch, prepare, selection, sameSlot, labelAt };
})();
