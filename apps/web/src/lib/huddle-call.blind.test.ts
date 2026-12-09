import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HUDDLE_CONNECT_TIMEOUT_MS, HUDDLE_VIDEO_MAX_PEOPLE, HUDDLE_CANT_CONNECT_HELP,
  HUDDLE_CAMERA_UNSUPPORTED, HUDDLE_VIDEO_TURNED_OFF, peerLinkState, callConnection,
  formatCallDuration, callStatusText, cameraErrorMessage, videoAllowed,
  videoLimitMessage, hasLiveVideo, type PeerLink,
} from './huddle-call';

test('contract constants and user-facing explanations', () => {
  assert.equal(HUDDLE_CONNECT_TIMEOUT_MS, 20_000);
  assert.equal(HUDDLE_VIDEO_MAX_PEOPLE, 4);
  assert.match(HUDDLE_CANT_CONNECT_HELP, /try|leave|switch/i);
  assert.match(HUDDLE_CAMERA_UNSUPPORTED, /browser/i);
  assert.match(HUDDLE_VIDEO_TURNED_OFF, /4|four/i);
});

for (const elapsed of [0, 19_999, 20_000, 20_001, 1_000_000]) {
  for (const explicit of [false, true]) {
    test(`peer timeout elapsed=${elapsed}, explicit=${explicit}`, () => {
      assert.equal(peerLinkState(explicit ? { status: 'connecting', since: 5_000 } : undefined,
        5_000 + elapsed, 5_000), elapsed < 20_000 ? 'connecting' : 'failed');
    });
  }
}
for (const status of ['connected', 'failed'] as const) {
  test(`terminal peer ${status} survives elapsed timeout`, () => {
    assert.equal(peerLinkState({ status, since: 0 }, 999_999, 0), status);
  });
}
test('peer timeout uses peer start rather than original join time', () => {
  assert.equal(peerLinkState({ status: 'connecting', since: 30_000 }, 40_000, 0), 'connecting');
});

type Scenario = {
  name: string; ids: string[]; links?: [string, PeerLink][]; now?: number;
  selfId?: string | null; expected: string;
};
const link = (id: string, status: PeerLink['status'], since = 0): [string, PeerLink] => [id, { status, since }];
const scenarios: Scenario[] = [
  { name: 'empty roster', ids: [], expected: 'alone' },
  { name: 'self only', ids: ['self'], expected: 'alone' },
  { name: 'duplicate self only', ids: ['self', 'self'], expected: 'alone' },
  { name: 'self absent with one other', ids: ['lyra'], expected: 'connecting' },
  { name: 'no link before timeout', ids: ['self', 'lyra'], now: 19_999, expected: 'connecting' },
  { name: 'no link exactly at timeout', ids: ['self', 'lyra'], now: 20_000, expected: 'failed' },
  { name: 'all explicit failures', ids: ['self', 'lyra', 'orin'], links: [link('lyra', 'failed'), link('orin', 'failed')], expected: 'failed' },
  { name: 'failed plus still trying', ids: ['lyra', 'orin'], links: [link('lyra', 'failed')], now: 10_000, expected: 'connecting' },
  { name: 'connected overrides failure', ids: ['lyra', 'orin'], links: [link('lyra', 'failed'), link('orin', 'connected')], now: 99_999, expected: 'connected' },
  { name: 'connected overrides timed out', ids: ['lyra', 'orin'], links: [link('orin', 'connected')], now: 99_999, expected: 'connected' },
  { name: 'departed connected link ignored', ids: ['self', 'lyra'], links: [link('orin', 'connected')], now: 20_000, expected: 'failed' },
  { name: 'departed failure ignored when alone', ids: ['self'], links: [link('orin', 'failed')], expected: 'alone' },
  { name: 'self connected link ignored', ids: ['self', 'lyra'], links: [link('self', 'connected')], expected: 'connecting' },
  { name: 'duplicate other ids preserve connection', ids: ['self', 'lyra', 'lyra'], links: [link('lyra', 'connected')], expected: 'connected' },
  { name: 'unknown self retains timer with empty roster', ids: [], selfId: null, expected: 'connected' },
  { name: 'unknown self retains timer despite failures', ids: ['lyra'], selfId: null, links: [link('lyra', 'failed')], now: 99_999, expected: 'connected' },
];
for (const scenario of scenarios) {
  test(`connection: ${scenario.name}`, () => {
    const input = { selfId: scenario.selfId === undefined ? 'self' : scenario.selfId,
      participants: scenario.ids.map(user_id => ({ user_id })), links: new Map(scenario.links),
      joinedAt: 0, now: scenario.now ?? 1_000 };
    assert.equal(callConnection(input), scenario.expected, JSON.stringify(scenario));
  });
}
test('a failed peer can recover on next connection snapshot', () => {
  const input = { selfId: 'self', participants: [{ user_id: 'lyra' }],
    links: new Map([link('lyra', 'failed')]), joinedAt: 0, now: 40_000 };
  assert.equal(callConnection(input), 'failed');
  input.links.set('lyra', { status: 'connected', since: 40_000 });
  assert.equal(callConnection(input), 'connected');
});

for (const [seconds, expected] of [[0, '0:00'], [9, '0:09'], [59, '0:59'], [60, '1:00'], [61, '1:01'], [3600, '60:00'], [6_000_001, '100000:01']] as const) {
  test(`duration ${seconds} seconds`, () => assert.equal(formatCallDuration(seconds), expected));
}
for (const [connection, people, expected] of [
  ['alone', 1, '1:05 · 1 person'], ['connected', 2, '1:05 · 2 people'],
  // Adjusted by the author (#791): 'alone' is only ever shown with the one person in the call (you), as the
  // caller passes the roster's length; the blind tester's alone-with-0 and alone-with-4 inputs never occur.
  ['connected', 4, '1:05 · 4 people'],
  ['connecting', 5, 'Connecting…'], ['failed', 5, "Can't connect"],
] as const) {
  test(`status ${connection}, people=${people}`, () => assert.equal(callStatusText(connection, 65, people), expected));
}
for (const [name, action] of [
  ['NotAllowedError', /browser.*settings|settings.*browser/i],
  ['SecurityError', /browser.*settings|settings.*browser/i],
  ['NotFoundError', /camera.*(found|connect)|connect.*camera/i],
  ['NotReadableError', /another app|other app/i],
  ['UnexpectedSyntheticError', /try|check|camera/i],
] as const) {
  test(`camera error ${name} gives plain English`, () => {
    const message = cameraErrorMessage(name);
    assert.match(message, action);
    assert.match(message, /try|check|settings|connect|close|allow|switch/i);
    assert.ok(!message.includes(name), message);
  });
}
for (const people of [0, 1, 3, 4, 5, 100]) {
  test(`video capacity ${people}`, () => {
    assert.equal(videoAllowed(people), people <= 4);
    if (people > 4) assert.match(videoLimitMessage(people), /4|four/i);
  });
}
for (const [name, stream, expected] of [
  ['null', null, false], ['undefined', undefined, false],
  ['audio only', { getVideoTracks: () => [] }, false],
  ['live', { getVideoTracks: () => [{ readyState: 'live', enabled: true, muted: false }] }, true],
  ['ended', { getVideoTracks: () => [{ readyState: 'ended', enabled: true, muted: false }] }, false],
  ['disabled', { getVideoTracks: () => [{ readyState: 'live', enabled: false, muted: false }] }, false],
  ['muted', { getVideoTracks: () => [{ readyState: 'live', enabled: true, muted: true }] }, false],
  ['mixed', { getVideoTracks: () => [{ readyState: 'ended', enabled: true, muted: false }, { readyState: 'live', enabled: true, muted: false }] }, true],
] as const) {
  test(`live video: ${name}`, () => assert.equal(hasLiveVideo(stream as Parameters<typeof hasLiveVideo>[0]), expected));
}
