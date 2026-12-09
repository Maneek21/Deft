/**
 * Run: pnpm --filter @deft/web exec tsx --test src/lib/huddle-call.test.ts
 *
 * What a call shows while it connects, when it can't connect, and the camera rules (#167 3c).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  callConnection,
  callStatusText,
  cameraErrorMessage,
  formatCallDuration,
  huddleErrorTitle,
  hasLiveVideo,
  HUDDLE_CAMERA_UNSUPPORTED,
  HUDDLE_CANT_CONNECT_HELP,
  HUDDLE_CONNECT_TIMEOUT_MS,
  HUDDLE_VIDEO_MAX_PEOPLE,
  HUDDLE_VIDEO_TURNED_OFF,
  peerLinkState,
  videoAllowed,
  videoLimitMessage,
  type PeerLink,
} from './huddle-call';

const nisha = { user_id: 'user-nisha' };
const tomas = { user_id: 'user-tomas' };
const priya = { user_id: 'user-priya' };
const joinedAt = 1_000_000;

const links = (entries: Record<string, PeerLink>) => new Map(Object.entries(entries));

test('alone in a call: nothing to connect to, so the timer shows', () => {
  assert.equal(callConnection({ selfId: nisha.user_id, participants: [nisha], links: links({}), joinedAt, now: joinedAt + 60_000 }), 'alone');
  assert.equal(callConnection({ selfId: nisha.user_id, participants: [], links: links({}), joinedAt, now: joinedAt }), 'alone');
});

test('two people, no media path yet: Connecting…, not a running timer', () => {
  const state = callConnection({ selfId: nisha.user_id, participants: [nisha, tomas], links: links({}), joinedAt, now: joinedAt + 2_000 });
  assert.equal(state, 'connecting');
  assert.equal(callStatusText(state, 2, 2), 'Connecting…');
});

test('a peer that is still trying stays Connecting… until the timeout, then the call can\'t connect', () => {
  const trying = links({ [tomas.user_id]: { status: 'connecting', since: joinedAt + 1_000 } });
  const base = { selfId: nisha.user_id, participants: [nisha, tomas], links: trying, joinedAt };
  assert.equal(callConnection({ ...base, now: joinedAt + 1_000 + HUDDLE_CONNECT_TIMEOUT_MS - 1 }), 'connecting');
  assert.equal(callConnection({ ...base, now: joinedAt + 1_000 + HUDDLE_CONNECT_TIMEOUT_MS }), 'failed');
});

test('a participant with no peer at all times out from the moment you joined', () => {
  const base = { selfId: nisha.user_id, participants: [nisha, tomas], links: links({}), joinedAt };
  assert.equal(callConnection({ ...base, now: joinedAt + HUDDLE_CONNECT_TIMEOUT_MS - 1 }), 'connecting');
  assert.equal(callConnection({ ...base, now: joinedAt + HUDDLE_CONNECT_TIMEOUT_MS }), 'failed');
});

test('a failed peer fails the call at once when it was the only other person', () => {
  const state = callConnection({
    selfId: nisha.user_id, participants: [nisha, tomas],
    links: links({ [tomas.user_id]: { status: 'failed', since: joinedAt + 500 } }), joinedAt, now: joinedAt + 600,
  });
  assert.equal(state, 'failed');
  assert.equal(callStatusText(state, 30, 2), "Can't connect");
});

test('one connected peer is enough for the call to count as connected and show the timer', () => {
  const state = callConnection({
    selfId: nisha.user_id, participants: [nisha, tomas, priya],
    links: links({
      [tomas.user_id]: { status: 'connected', since: joinedAt + 900 },
      [priya.user_id]: { status: 'failed', since: joinedAt + 800 },
    }),
    joinedAt, now: joinedAt + 60_000,
  });
  assert.equal(state, 'connected');
  assert.equal(callStatusText(state, 65, 3), '1:05 · 3 people');
});

test('a connection that arrives after the timeout clears Can\'t connect', () => {
  const state = callConnection({
    selfId: nisha.user_id, participants: [nisha, tomas],
    links: links({ [tomas.user_id]: { status: 'connected', since: joinedAt + HUDDLE_CONNECT_TIMEOUT_MS + 5_000 } }),
    joinedAt, now: joinedAt + HUDDLE_CONNECT_TIMEOUT_MS + 6_000,
  });
  assert.equal(state, 'connected');
});

test('with one still trying and one failed, the call is still connecting', () => {
  const state = callConnection({
    selfId: nisha.user_id, participants: [nisha, tomas, priya],
    links: links({
      [tomas.user_id]: { status: 'failed', since: joinedAt + 100 },
      [priya.user_id]: { status: 'connecting', since: joinedAt + 200 },
    }),
    joinedAt, now: joinedAt + 1_000,
  });
  assert.equal(state, 'connecting');
});

test('links left over from people who have gone do not count', () => {
  const state = callConnection({
    selfId: nisha.user_id, participants: [nisha, tomas],
    links: links({ 'user-gone': { status: 'connected', since: joinedAt } }),
    joinedAt, now: joinedAt + HUDDLE_CONNECT_TIMEOUT_MS + 1,
  });
  assert.equal(state, 'failed');
});

test('without knowing who you are, the call keeps today\'s timer instead of guessing', () => {
  assert.equal(callConnection({ selfId: null, participants: [nisha, tomas], links: links({}), joinedAt, now: joinedAt + 60_000 }), 'connected');
});

test('peerLinkState applies the timeout to a single peer', () => {
  assert.equal(peerLinkState(undefined, joinedAt + 10, joinedAt), 'connecting');
  assert.equal(peerLinkState(undefined, joinedAt + HUDDLE_CONNECT_TIMEOUT_MS, joinedAt), 'failed');
  assert.equal(peerLinkState({ status: 'connected', since: joinedAt }, joinedAt + 10 * HUDDLE_CONNECT_TIMEOUT_MS, joinedAt), 'connected');
  assert.equal(peerLinkState({ status: 'failed', since: joinedAt }, joinedAt + 1, joinedAt), 'failed');
});

test('the status line keeps today\'s wording once connected or alone', () => {
  assert.equal(callStatusText('alone', 0, 1), '0:00 · 1 person');
  assert.equal(callStatusText('connected', 600, 4), '10:00 · 4 people');
  assert.equal(formatCallDuration(59), '0:59');
  assert.equal(formatCallDuration(3_725), '62:05');
});

test('the can\'t-connect help says what happened and what to do, in plain words', () => {
  assert.match(HUDDLE_CANT_CONNECT_HELP, /network/i);
  assert.match(HUDDLE_CANT_CONNECT_HELP, /Leave/);
  assert.doesNotMatch(HUDDLE_CANT_CONNECT_HELP, /ICE|TURN|STUN|WebRTC|peer/);
});

test('camera errors say what to do for each way the camera can be refused', () => {
  const blocked = cameraErrorMessage('NotAllowedError');
  assert.match(blocked, /^Camera access is blocked\./);
  assert.match(blocked, /browser settings/);
  assert.equal(cameraErrorMessage('SecurityError'), blocked);
  assert.equal(cameraErrorMessage('NotFoundError'), 'No camera was found. Connect one and try again.');
  assert.equal(cameraErrorMessage('OverconstrainedError'), 'No camera was found. Connect one and try again.');
  const busy = cameraErrorMessage('NotReadableError');
  assert.match(busy, /another app/);
  assert.equal(cameraErrorMessage('AbortError'), busy);
  assert.equal(cameraErrorMessage(''), 'Deft could not turn on your camera. Try again.');
  assert.equal(cameraErrorMessage('TypeError'), 'Deft could not turn on your camera. Try again.');
  assert.equal(HUDDLE_CAMERA_UNSUPPORTED, 'Video is not supported by this browser.');
  for (const name of ['NotAllowedError', 'NotFoundError', 'NotReadableError', 'Other']) {
    assert.doesNotMatch(cameraErrorMessage(name), /Error\b|DOMException|getUserMedia/);
  }
});

test('video is for calls of up to four people', () => {
  assert.equal(HUDDLE_VIDEO_MAX_PEOPLE, 4);
  assert.equal(videoAllowed(1), true);
  assert.equal(videoAllowed(4), true);
  assert.equal(videoAllowed(5), false);
  assert.equal(videoLimitMessage(5), 'Video works in calls of up to 4 people. This call has 5.');
  assert.equal(HUDDLE_VIDEO_TURNED_OFF, 'Your camera was turned off because video works in calls of up to 4 people.');
});

test('hasLiveVideo is true only for a live, unmuted, enabled video track', () => {
  const stream = (...tracks: Array<{ readyState: string; muted: boolean; enabled: boolean }>) => ({ getVideoTracks: () => tracks });
  assert.equal(hasLiveVideo(null), false);
  assert.equal(hasLiveVideo(undefined), false);
  assert.equal(hasLiveVideo(stream()), false);
  assert.equal(hasLiveVideo(stream({ readyState: 'live', muted: false, enabled: true })), true);
  assert.equal(hasLiveVideo(stream({ readyState: 'ended', muted: false, enabled: true })), false);
  assert.equal(hasLiveVideo(stream({ readyState: 'live', muted: true, enabled: true })), false);
  assert.equal(hasLiveVideo(stream({ readyState: 'live', muted: false, enabled: false })), false);
  assert.equal(hasLiveVideo(stream(
    { readyState: 'ended', muted: false, enabled: true },
    { readyState: 'live', muted: false, enabled: true },
  )), true);
});

test('a camera problem is titled as one, since the call carries on; other problems keep the huddle title', () => {
  assert.equal(huddleErrorTitle('camera'), 'Camera unavailable');
  for (const source of ['microphone', 'connection', 'server', 'state'] as const) {
    assert.equal(huddleErrorTitle(source), 'Huddle unavailable');
  }
});
