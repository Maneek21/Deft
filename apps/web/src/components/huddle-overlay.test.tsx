/**
 * Run: pnpm --filter @deft/web exec tsx --test src/components/huddle-overlay.test.tsx
 *
 * The call overlay (#167 3c): Leave on every view, Connecting… and Can't connect in place of a running timer,
 * the camera button, and video tiles. Each of the four views carries data-huddle-view so a check reads one view.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatContext } from '../lib/chat-context';
import { HuddleOverlay, HuddleOverlayView } from './huddle-overlay';
import { HuddleRingToast } from './huddle-ring-toast';
import { HUDDLE_CANT_CONNECT_HELP, videoLimitMessage } from '../lib/huddle-call';

const nisha = { user_id: 'user-nisha', user_name: 'Nisha Rao', muted: false };
const tomas = { user_id: 'user-tomas', user_name: 'Tomas Berg', muted: true };
const members = [
  { id: 'user-nisha', name: 'Nisha Rao' },
  { id: 'user-tomas', name: 'Tomas Berg' },
  { id: 'user-priya', name: 'Priya Shah' },
  { id: 'user-oskar', name: 'Oskar Lind' },
  { id: 'user-mei', name: 'Mei Tan' },
];
const fakeStream = {} as MediaStream;
const noop = () => {};

type Props = Parameters<typeof HuddleOverlayView>[0];
function render(overrides: Partial<Props> = {}) {
  const props: Props = {
    huddleId: 'huddle-1',
    spaceId: 'space-1',
    place: '#night-shift',
    orgMembers: members,
    participants: [nisha, tomas],
    muted: false,
    duration: 65,
    expanded: false,
    speakingMap: new Map(),
    connection: 'connected',
    selfUserId: nisha.user_id,
    cameraOn: false,
    localVideo: null,
    remoteVideos: new Map(),
    onToggleMute: noop,
    onToggleExpanded: noop,
    onLeave: noop,
    onToggleCamera: noop,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(HuddleOverlayView, props));
}

/** The markup of each view, by its data-huddle-view name. */
function views(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  const parts = html.split('data-huddle-view="').slice(1);
  for (const part of parts) {
    const name = part.slice(0, part.indexOf('"'));
    out[name] = part;
  }
  return out;
}

const leaveButtons = (markup: string) => markup.match(/aria-label="Leave huddle"/g)?.length ?? 0;

test('the laptop compact call bar has a Leave button', () => {
  const v = views(render({ expanded: false }));
  assert.ok(v['compact-laptop'], 'the laptop compact bar is rendered');
  assert.equal(leaveButtons(v['compact-laptop']), 1);
  assert.equal(leaveButtons(v['compact-phone']), 1);
});

test('every view of an open call keeps a Leave button', () => {
  const v = views(render({ expanded: true }));
  for (const name of ['sheet-phone', 'panel-laptop', 'compact-laptop']) {
    assert.ok(v[name], `${name} is rendered`);
    assert.equal(leaveButtons(v[name]), 1, `${name} has one Leave`);
  }
});

test('while connecting, every view says Connecting… and shows no running timer or head count', () => {
  for (const expanded of [false, true]) {
    const html = render({ connection: 'connecting', expanded });
    const v = views(html);
    for (const [name, markup] of Object.entries(v)) {
      assert.match(markup, /Connecting…/, `${name} says Connecting…`);
      assert.doesNotMatch(markup, /1:05/, `${name} shows no timer`);
      assert.doesNotMatch(markup, /2 people/, `${name} shows no head count`);
      assert.match(markup, /role="status"/, `${name} announces the state`);
    }
  }
});

test('a call that cannot connect says so plainly, explains it in the open views, and keeps Leave', () => {
  const compact = views(render({ connection: 'failed', expanded: false }));
  for (const name of ['compact-phone', 'compact-laptop']) {
    assert.match(compact[name], /Can(&#x27;|')t connect/, `${name} says Can't connect`);
    assert.doesNotMatch(compact[name], /1:05|2 people/);
    assert.equal(leaveButtons(compact[name]), 1);
  }
  const open = views(render({ connection: 'failed', expanded: true }));
  const help = HUDDLE_CANT_CONNECT_HELP.replace(/'/g, '&#x27;');
  for (const name of ['sheet-phone', 'panel-laptop']) {
    assert.match(open[name], /Can(&#x27;|')t connect/);
    assert.ok(open[name].includes(help), `${name} explains what to do`);
    assert.equal(leaveButtons(open[name]), 1);
  }
});

test('once connected, the timer and head count read as before', () => {
  const v = views(render({ connection: 'connected', expanded: true }));
  for (const [name, markup] of Object.entries(v)) {
    assert.match(markup, /1:05 · 2 people/, `${name} shows the timer`);
    assert.doesNotMatch(markup, /Connecting…|t connect/);
  }
  assert.match(views(render({ connection: 'alone', participants: [nisha], duration: 3 }))['compact-laptop'], /0:03 · 1 person/);
});

test('the camera button is on the open views and the laptop bar, and says what it will do', () => {
  const off = views(render({ expanded: true, cameraOn: false }));
  for (const name of ['sheet-phone', 'panel-laptop', 'compact-laptop']) {
    assert.match(off[name], /aria-label="Turn camera on"[^>]*aria-pressed="false"|aria-pressed="false"[^>]*aria-label="Turn camera on"/, `${name} offers the camera`);
  }
  const on = views(render({ expanded: true, cameraOn: true, localVideo: fakeStream }));
  for (const name of ['sheet-phone', 'panel-laptop', 'compact-laptop']) {
    assert.match(on[name], /aria-label="Turn camera off"[^>]*aria-pressed="true"|aria-pressed="true"[^>]*aria-label="Turn camera off"/, `${name} offers to stop the camera`);
  }
});

test('with five people in the call, the camera button is off and says why', () => {
  const five = [nisha, tomas,
    { user_id: 'user-priya', user_name: 'Priya Shah', muted: false },
    { user_id: 'user-oskar', user_name: 'Oskar Lind', muted: false },
    { user_id: 'user-mei', user_name: 'Mei Tan', muted: false }];
  const v = views(render({ expanded: true, participants: five }));
  for (const name of ['sheet-phone', 'panel-laptop', 'compact-laptop']) {
    const button = v[name].match(/<button[^>]*Turn camera on[^>]*>/)?.[0] ?? '';
    assert.match(button, /disabled=""/, `${name} camera is disabled`);
    assert.ok(v[name].includes(videoLimitMessage(5)), `${name} says video is for up to 4 people`);
  }
});

test('an audio-only call shows no video at all', () => {
  const html = render({ expanded: true });
  assert.doesNotMatch(html, /<video/);
  assert.doesNotMatch(html, /data-huddle-grid="video"/);
});

test('with cameras on, the open views show your mirrored self-view and the others\' video, with avatars for the rest', () => {
  const three = [nisha, tomas, { user_id: 'user-priya', user_name: 'Priya Shah', muted: false }];
  const v = views(render({
    expanded: true, participants: three, cameraOn: true, localVideo: fakeStream,
    remoteVideos: new Map([['user-tomas', fakeStream]]),
  }));
  for (const name of ['sheet-phone', 'panel-laptop']) {
    const markup = v[name];
    assert.match(markup, /data-huddle-grid="video"/, `${name} uses the video grid`);
    const self = markup.match(/<video[^>]*data-huddle-video="self"[^>]*>/)?.[0];
    assert.ok(self, `${name} shows the self-view`);
    assert.match(self!, /scaleX\(-1\)/, 'the self-view is mirrored');
    assert.match(self!, /playsinline=""/i, 'plays inline on a phone');
    const remote = markup.match(/<video[^>]*data-huddle-video="user-tomas"[^>]*>/)?.[0];
    assert.ok(remote, `${name} shows Tomas's video`);
    assert.doesNotMatch(remote!, /scaleX\(-1\)/, 'other people are not mirrored');
    assert.doesNotMatch(markup, /data-huddle-video="user-priya"/, 'Priya has no camera on');
    assert.match(markup, /aria-label="Nisha Rao \(you\), camera on"/);
    assert.match(markup, /aria-label="Tomas Berg, camera on, muted"/);
    assert.match(markup, /aria-label="Priya Shah, camera off"/);
  }
  // The compact bars stay small: no video in them.
  assert.doesNotMatch(v['compact-laptop'], /<video/);
});

test('someone else\'s camera alone is enough for the video grid, without your own camera', () => {
  const v = views(render({ expanded: true, remoteVideos: new Map([['user-tomas', fakeStream]]) }));
  assert.match(v['panel-laptop'], /data-huddle-grid="video"/);
  assert.doesNotMatch(v['panel-laptop'], /data-huddle-video="self"/);
  assert.match(v['panel-laptop'], /data-huddle-video="user-tomas"/);
});

// The blind tester's 6 rosters (#791). The server never sends them (huddle-rooms.ts keys a call's people by user id
// and adds you before huddle:joined), but a stale or out-of-order roster must not break the call: each one renders
// every view, with no throw and no React warning, a status line, and a Leave button.
const rogueRosters: Array<[string, Props['participants'], Props['connection']]> = [
  ['duplicate ids', [nisha, tomas, tomas], 'connected'],
  ['duplicate you, alone', [nisha, nisha], 'alone'],
  ['you missing', [tomas], 'connecting'],
  ['empty, alone', [], 'alone'],
  ['alone with 4 listed', [nisha, tomas, { user_id: 'user-priya', user_name: 'Priya Shah', muted: false }, { user_id: 'user-oskar', user_name: 'Oskar Lind', muted: false }], 'alone'],
  ['five with one duplicate, camera on', [nisha, tomas, tomas, { user_id: 'user-priya', user_name: 'Priya Shah', muted: false }, { user_id: 'user-oskar', user_name: 'Oskar Lind', muted: false }], 'connected'],
];
for (const [name, participants, connection] of rogueRosters) {
  for (const expanded of [false, true]) {
    for (const state of [connection, 'failed'] as const) {
      test(`a roster the server never sends (${name}, ${state}, expanded=${expanded}) still renders a usable call`, () => {
        const logged: string[] = [];
        const original = console.error;
        console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
        let html = '';
        try {
          html = render({
            participants, connection: state, expanded,
            cameraOn: name.includes('camera on'), localVideo: name.includes('camera on') ? fakeStream : null,
            remoteVideos: name.includes('camera on') ? new Map([['user-tomas', fakeStream]]) : new Map(),
          });
        } finally {
          console.error = original;
        }
        assert.deepEqual(logged, [], 'no React warning or error');
        const v = views(html);
        const expected = expanded ? ['sheet-phone', 'panel-laptop', 'compact-laptop'] : ['compact-phone', 'compact-laptop'];
        assert.deepEqual(Object.keys(v).sort(), [...expected].sort());
        for (const view of expected) {
          assert.equal(leaveButtons(v[view]), 1, `${view} has Leave`);
          assert.match(v[view], /role="status"[^>]*>[^<]+</, `${view} has a status line with text`);
        }
      });
    }
  }
}

test('a person listed twice gets one tile and is counted once (React keys stay unique in the browser)', () => {
  const html = render({
    participants: [nisha, tomas, tomas], expanded: true, connection: 'connected',
    cameraOn: true, localVideo: fakeStream, remoteVideos: new Map([['user-tomas', fakeStream]]),
  });
  const v = views(html);
  for (const name of ['sheet-phone', 'panel-laptop']) {
    assert.equal(v[name].match(/data-huddle-video="user-tomas"/g)?.length ?? 0, 1, `${name}: one tile for Tomas`);
    assert.match(v[name], /1:05 · 2 people/, `${name}: counted once`);
  }
});

test('with a camera off, the tile says the name once (170)', () => {
  const html = render({ expanded: true, remoteVideos: new Map([['user-tomas', fakeStream]]) });
  for (const [name, markup] of Object.entries(views(html)).filter(([, view]) => view.includes('data-huddle-grid="video"'))) {
    const grid = markup.slice(markup.indexOf('data-huddle-grid="video"'));
    const tile = grid.slice(grid.indexOf('aria-label="Nisha Rao (you), camera off"'), grid.indexOf('aria-label="Tomas Berg'));
    assert.ok(tile.includes('data-avatar'), `${name}: an avatar in place of the picture`);
    assert.doesNotMatch(tile, /title="|role="img"/, `${name}: the avatar does not say it again`);
  }
});

test('no text in the call or an invitation is under 11px (170)', () => {
  const five = members.map(({ id, name }) => ({ user_id: id, user_name: name, muted: false }));
  const ring = { id: 'r1', huddle_id: 'h1', space_id: 's1', space_name: 'night-shift', created_by_name: 'Nisha Rao', participants: [{}] } as unknown as Parameters<typeof HuddleRingToast>[0]['rings'][0];
  const html = [
    render({ participants: five }), render({ participants: five, expanded: true }),
    renderToStaticMarkup(createElement(HuddleRingToast, { rings: [ring], spaces: [], busy: false, onJoin: noop, onDismiss: noop })),
  ].join('');
  const sizes = [...html.matchAll(/text-\[(\d+)px\]|font-size:(\d+)px/g)].map((match) => Number(match[1] ?? match[2]));
  assert.ok(sizes.length > 20);
  assert.ok(Math.min(...sizes) >= 11, `smallest: ${Math.min(...sizes)}`);
});

test('an invitation names a channel with #, a group message by its people, and a direct message not at all (170)', () => {
  const said = (type: string | null, space_name: string) => {
    const ring = { id: 'r1', huddle_id: 'h1', space_id: 's1', space_name, created_by_name: 'Kai Moreno', participants: [{}], received_at: 0 } as unknown as Parameters<typeof HuddleRingToast>[0]['rings'][0];
    const html = renderToStaticMarkup(createElement(HuddleRingToast, { rings: [ring], spaces: type ? [{ id: 's1', type }] : [], busy: false, onJoin: noop, onDismiss: noop }));
    const line = html.slice(html.indexOf('<p'), html.indexOf('</p>') + 4);
    return [...line.matchAll(/>([^<]+)</g)].map((match) => match[1]).join('');
  };
  assert.equal(said('public', 'launch'), 'Kai Moreno started a huddle in #launch');
  assert.equal(said('private', 'launch'), 'Kai Moreno started a huddle in #launch');
  assert.equal(said('dm', 'Nadia Okafor, Kai Moreno'), 'Kai Moreno started a huddle');
  assert.equal(said('group_dm', 'Nadia Okafor, Kai Moreno, Mei Tan'), 'Kai Moreno started a huddle in Nadia, Kai and Mei');
  assert.equal(said(null, 'Nadia Okafor, Kai Moreno'), 'Kai Moreno started a huddle', 'a chat this screen does not know: no guess');
});

test('the call says "#" for a channel only, and a direct message by the other person, in the strip and in the open call (170)', () => {
  const said = (space: Record<string, unknown> | null) => {
    const call = {
      huddleId: 'h1', spaceId: 's1', participants: [nisha, tomas], muted: false, duration: 65, expanded: true, speakingMap: new Map(), connection: 'connected' as const,
      selfUserId: nisha.user_id, cameraOn: false, localVideo: null, remoteVideos: new Map(), onToggleMute: noop, onToggleExpanded: noop, onLeave: noop, onToggleCamera: noop,
    };
    const context = { spaces: space ? [{ id: 's1', ...space }] : [], orgMembers: members } as unknown as Parameters<typeof ChatContext.Provider>[0]['value'];
    const strip = (expanded: boolean) => renderToStaticMarkup(createElement(ChatContext.Provider, { value: context }, createElement(HuddleOverlay, { ...call, expanded })));
    const html = strip(true) + strip(false);
    // Each view's title: the half-bold line.
    const titles = [...html.matchAll(/class="text-\[1[34]px\] font-semibold truncate"[^>]*>([^<]+)</g)].map((match) => match[1]);
    assert.ok(titles.length >= 4, 'the phone strip and sheet, the laptop strip and panel');
    return [...new Set(titles)];
  };
  assert.deepEqual(said({ name: 'launch', type: 'public' }), ['#launch']);
  assert.deepEqual(said({ name: 'launch', type: 'private' }), ['#launch']);
  assert.deepEqual(said({ name: 'Nisha Rao, Tomas Berg', type: 'dm', member_ids: ['user-nisha', 'user-tomas'] }), ['Tomas Berg']);
  assert.deepEqual(said({ name: 'Nisha Rao, Tomas Berg, Mei Tan', type: 'group_dm', member_ids: ['user-nisha', 'user-tomas', 'user-mei'] }), ['Tomas and Mei']);
  assert.deepEqual(said(null), ['Huddle'], 'a chat this screen does not know');
});
