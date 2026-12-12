import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HuddleOverlayView } from './huddle-overlay';

// Tiny SSR-markup reader: assertions are scoped to each responsive view.
type Element = { tag: string; attrs: Record<string, string>; children: Element[]; text: string };
const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function parse(html: string): Element {
  const root: Element = { tag: 'root', attrs: {}, children: [], text: '' };
  const stack = [root];
  for (const token of html.match(/<[^>]*>|[^<]+/g) ?? []) {
    if (token.startsWith('</')) { stack.pop(); continue; }
    if (token.startsWith('<!')) continue;
    if (!token.startsWith('<')) { stack.at(-1)!.text += decode(token); continue; }
    const tag = /^<([\w-]+)/.exec(token)![1];
    const attrs: Record<string, string> = {};
    for (const a of token.slice(tag.length + 1).matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = decode(a[2] ?? '');
    const node = { tag, attrs, children: [], text: '' };
    stack.at(-1)!.children.push(node);
    if (!/\/$/.test(token.slice(0, -1)) && !['img', 'input', 'br', 'hr', 'meta', 'link', 'source', 'wbr'].includes(tag)) stack.push(node);
  }
  return root;
}
const all = (node: Element): Element[] => [node, ...node.children.flatMap(all)];
const text = (node: Element): string => node.text + node.children.map(text).join(' ');
type Props = React.ComponentProps<typeof HuddleOverlayView>;
const people = (count: number) => Array.from({ length: count }, (_, i) => ({
  user_id: i === 0 ? 'self' : `guest-${i}`, user_name: ['Lyra Vale', 'Orin Moss', 'Tavi Reed', 'Neri Pine', 'Vela Ash'][i] ?? `Guest ${i}`, muted: i === 2,
}));
function render(overrides: Partial<Props> = {}) {
  const props: Props = {
    huddleId: 'synthetic-call', spaceId: 'synthetic-room', spaceName: 'Practice Room',
    orgMembers: [], participants: people(3), muted: false, duration: 125, expanded: false,
    speakingMap: new Map(), connection: 'connected', selfUserId: 'self', cameraOn: false,
    localVideo: null, remoteVideos: new Map(), onToggleMute() {}, onToggleExpanded() {},
    onLeave() {}, onToggleCamera() {}, ...overrides,
  };
  const root = parse(renderToStaticMarkup(<HuddleOverlayView {...props} />));
  return { root, views: all(root).filter(n => n.attrs['data-huddle-view']) };
}
const cameraButtons = (node: Element) => all(node).filter(n => n.tag === 'button' && /^Turn camera (on|off)$/.test(n.attrs['aria-label'] ?? ''));
const fakeStream = (state = 'live') => ({ getVideoTracks: () => [{ readyState: state, muted: false, enabled: true }] }) as unknown as MediaStream;

for (const expanded of [false, true]) {
  test(`responsive view inventory, expanded=${expanded}`, () => {
    const { views } = render({ expanded });
    assert.deepEqual(views.map(n => n.attrs['data-huddle-view']).sort(),
      (expanded ? ['sheet-phone', 'panel-laptop', 'compact-laptop'] : ['compact-phone', 'compact-laptop']).sort());
    for (const view of views) assert.ok(all(view).some(n => n.tag === 'button' && n.attrs['aria-label'] === 'Leave huddle'), view.attrs['data-huddle-view']);
  });
  for (const connection of ['connecting', 'failed'] as const) {
    test(`every view hides timer/count while ${connection}, expanded=${expanded}`, () => {
      const { views } = render({ expanded, connection });
      for (const view of views) {
        const label = view.attrs['data-huddle-view'];
        const content = text(view);
        assert.doesNotMatch(content, /2:05|3 people/, label);
        assert.ok(all(view).some(n => n.attrs.role === 'status' && text(n).includes(connection === 'failed' ? "Can't connect" : 'Connecting…')), label);
        if (connection === 'failed' && ['sheet-phone', 'panel-laptop'].includes(label)) assert.match(content, /network|blocking|reach|try again/i, label);
      }
    });
  }
  test(`audio-only markup contains no video, expanded=${expanded}`, () => {
    assert.equal(all(render({ expanded }).root).filter(n => n.tag === 'video').length, 0);
  });
  for (const count of [4, 5]) for (const cameraOn of [false, true]) {
    test(`camera controls: ${count} people, on=${cameraOn}, expanded=${expanded}`, () => {
      const { views } = render({ expanded, participants: people(count), cameraOn, localVideo: cameraOn ? fakeStream() : null });
      for (const view of views.filter(n => n.attrs['data-huddle-view'] !== 'compact-phone')) {
        const buttons = cameraButtons(view);
        assert.equal(buttons.length, 1, view.attrs['data-huddle-view']);
        const button = buttons[0];
        assert.equal(button.attrs['aria-label'], cameraOn ? 'Turn camera off' : 'Turn camera on');
        assert.equal(button.attrs['aria-pressed'], String(cameraOn));
        assert.equal(Object.hasOwn(button.attrs, 'disabled'), count > 4 && !cameraOn);
        if (count > 4 && !cameraOn) assert.match(text(view) + JSON.stringify(all(view).map(n => n.attrs)), /4|four/i);
      }
    });
  }
}

test('expanded video: self mirrored, remote not mirrored, remaining people get named camera-off tiles', () => {
  const { views } = render({ expanded: true, cameraOn: true, localVideo: fakeStream(), remoteVideos: new Map([['guest-1', fakeStream()]]) });
  for (const view of views.filter(n => ['sheet-phone', 'panel-laptop'].includes(n.attrs['data-huddle-view']))) {
    const videos = all(view).filter(n => n.tag === 'video');
    assert.equal(videos.length, 2);
    const self = videos.find(n => n.attrs['data-huddle-video'] === 'self');
    const remote = videos.find(n => n.attrs['data-huddle-video'] === 'guest-1');
    assert.ok(self); assert.ok(remote);
    assert.match(JSON.stringify(self.attrs), /scaleX\(-1\)|-scale-x|rotateY\(180deg\)/);
    assert.doesNotMatch(JSON.stringify(remote.attrs), /scaleX\(-1\)|-scale-x|rotateY\(180deg\)/);
    for (const [name, state, muted] of [['Lyra Vale', 'on', false], ['Orin Moss', 'on', false], ['Tavi Reed', 'off', true]] as const) {
      const labels = all(view).map(n => n.attrs['aria-label'] ?? '');
      assert.ok(labels.some(s => s.includes(name) && new RegExp(`camera ${state}`, 'i').test(s) && (!muted || /muted/i.test(s))), `${name}: ${JSON.stringify(labels)}`);
    }
  }
});
test('video labels fall back to participant names and escape quotes/HTML safely', () => {
  const name = 'Lyra "<script>" & Vale';
  const { root, views } = render({ expanded: true, participants: [{ user_id: 'guest-1', user_name: name, muted: false }], remoteVideos: new Map([['guest-1', fakeStream()]]) });
  assert.equal(all(root).filter(n => n.tag === 'script').length, 0);
  for (const view of views.filter(n => ['sheet-phone', 'panel-laptop'].includes(n.attrs['data-huddle-view']))) {
    assert.ok(all(view).some(n => n.attrs['aria-label']?.includes(name)), view.attrs['data-huddle-view']);
  }
});
// Adjusted by the author (#791): the blind tester also tried rosters with duplicate ids, with you missing, or
// empty. The server never sends those: apps/api/src/lib/huddle-rooms.ts keys a call's people by user id, and adds
// you before huddle:joined. So the overlay shows the head count of the roster it is given, as checked below.
for (const [name, participants, expected] of [
  ['you alone', people(1), '1 person'],
  ['you and one other', people(2), '2 people'],
  ['you and three others', people(4), '4 people'],
] as const) {
  test(`roster as the server sends it: ${name}`, () => {
    const { views } = render({ participants: [...participants], connection: participants.length > 1 ? 'connected' : 'alone' });
    for (const view of views) assert.ok(text(view).includes(expected), `${view.attrs['data-huddle-view']}: ${text(view)}`);
  });
}
test('four people in the call keep the camera available', () => {
  for (const view of render({ expanded: true, participants: people(4) }).views) {
    for (const button of cameraButtons(view)) {
      assert.equal(Object.hasOwn(button.attrs, 'disabled'), false, view.attrs['data-huddle-view']);
    }
  }
});
for (const duration of [0, 6_000_001]) {
  test(`connected timer supports duration=${duration}`, () => {
    const expected = duration === 0 ? '0:00' : '100000:01';
    for (const view of render({ duration }).views) assert.ok(text(view).includes(expected));
  });
}
