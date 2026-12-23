/** A shared screen in a call: what the others see, what the person who shares sees, and when the button is there. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HuddleOverlayView } from '../components/huddle-overlay';
import { huddleErrorTitle, screenErrorMessage } from '../lib/huddle-call';

type Props = Parameters<typeof HuddleOverlayView>[0];
const names = ['Nisha Rao', 'Mei Tan', 'Tomas Berg', 'Priya Shah', 'Oskar Lind'];
const id = (name: string) => `user-${name.split(' ')[0].toLowerCase()}`;
const people = (count: number) => names.slice(0, count).map((name) => ({ user_id: id(name), user_name: name, muted: false }));
const stream = {} as MediaStream;
const noop = () => {};
const screen = (over: Partial<NonNullable<Props['screen']>> = {}) => ({ sharer: null, mine: false, supported: true, onToggle: noop, ...over });
function render(over: Partial<Props> = {}) {
  return renderToStaticMarkup(createElement(HuddleOverlayView, {
    huddleId: 'h1', spaceId: 's1', place: '#launch', orgMembers: names.map((name) => ({ id: id(name), name })), participants: people(3), muted: false,
    duration: 65, expanded: true, speakingMap: new Map(), connection: 'connected', selfUserId: 'user-nisha', cameraOn: false, localVideo: null,
    remoteVideos: new Map(), onToggleMute: noop, onToggleExpanded: noop, onLeave: noop, onToggleCamera: noop, screen: screen(), ...over,
  }));
}
const views = (html: string) => Object.fromEntries(html.split('data-huddle-view="').slice(1).map((part) => [part.slice(0, part.indexOf('"')), part]));
const text = (markup: string) => markup.replace(/<[^>]*>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');
const button = (markup: string, name: string) => markup.match(new RegExp(`<button[^>]*aria-label="${name}"[^>]*>`))?.[0];
const OPEN = ['sheet-phone', 'panel-laptop'];

test('the shared picture is whole and not mirrored, with who shares above it and the people small', () => {
  const v = views(render({ screen: screen({ sharer: 'user-mei' }), remoteVideos: new Map([['user-mei', stream], ['user-tomas', stream]]) }));
  for (const name of OPEN) {
    const picture = v[name].match(/<video[^>]*data-huddle-video="screen"[^>]*>/)?.[0];
    assert.ok(picture, name);
    assert.match(picture, /object-contain/);
    assert.doesNotMatch(picture, /object-cover|scaleX/);
    assert.match(text(v[name]), /Mei is sharing their screen/);
    assert.doesNotMatch(v[name], /data-huddle-video="user-mei"/, 'not a second time as a camera');
    assert.match(v[name], /data-huddle-video="user-tomas"/, 'a camera stays a camera');
    assert.match(v[name], /aria-label="Mei Tan, sharing their screen"/);
  }
});

test('which picture is a screen comes from the room, not from the picture', () => {
  const v = views(render({ remoteVideos: new Map([['user-mei', stream]]) }));
  for (const name of OPEN) {
    assert.doesNotMatch(v[name], /data-huddle-video="screen"/);
    assert.match(v[name], /data-huddle-video="user-mei"/);
    assert.doesNotMatch(text(v[name]), /sharing/);
  }
});

test('until the picture arrives the call says it is waiting for it', () => {
  const v = views(render({ screen: screen({ sharer: 'user-mei' }) }));
  for (const name of OPEN) {
    assert.match(text(v[name]), /Waiting for the picture…/);
    assert.doesNotMatch(v[name], /<video/);
  }
});

test('somebody who shares and is not in the call any more shows nothing', () => {
  assert.doesNotMatch(text(render({ screen: screen({ sharer: 'user-gone' }) })), /sharing/);
});

test('a small call says who shares and offers to watch', () => {
  const v = views(render({ expanded: false, screen: screen({ sharer: 'user-mei' }) }));
  for (const name of ['compact-phone', 'compact-laptop']) {
    assert.match(text(v[name]), /Mei is sharing their screen Watch/, name);
  }
});

test('the person who shares sees a bar with Stop in every view, not their own picture', () => {
  for (const expanded of [false, true]) {
    const v = views(render({ expanded, screen: screen({ sharer: 'user-nisha', mine: true }), cameraOn: true, localVideo: stream }));
    for (const [name, markup] of Object.entries(v).filter(([name]) => name !== 'panel-laptop')) {
      assert.match(text(markup), /You're sharing your screen Stop/, name);
      assert.ok(button(markup, 'Stop sharing your screen'), name);
      assert.doesNotMatch(markup, /<video/, name);
    }
    if (!expanded) continue;
    for (const name of OPEN) {
      assert.match(button(v[name], 'Stop sharing') ?? '', /aria-pressed="true"/);
      assert.match(text(v[name]), /Your camera comes back when you stop sharing\./);
      assert.doesNotMatch(button(v[name], 'Turn camera off') ?? '', /disabled=""/);
    }
  }
});

test('without a camera on, the camera waits until sharing stops, and says so', () => {
  const v = views(render({ screen: screen({ sharer: 'user-nisha', mine: true }) }));
  for (const name of OPEN) {
    assert.match(button(v[name], 'Turn camera on') ?? '', /disabled=""/);
    assert.match(text(v[name]), /Stop sharing your screen to turn on your camera\./);
  }
});

test('the button is there only where the browser can share', () => {
  for (const name of OPEN) {
    const there = button(views(render())[name], 'Share screen');
    assert.ok(there, name);
    assert.doesNotMatch(there, /disabled=""/);
    for (const other of [undefined, screen({ supported: false })]) {
      const html = views(render({ screen: other, participants: people(5) }))[name];
      assert.equal(button(html, 'Share screen'), undefined);
      assert.doesNotMatch(text(html), /screen/);
    }
  }
});

test('the button says why it is off: with five people, and while somebody else shares', () => {
  for (const name of OPEN) {
    const five = views(render({ participants: people(5) }))[name];
    assert.match(button(five, 'Share screen') ?? '', /disabled=""/);
    assert.match(text(five), /Video works in calls of up to 4 people\. This call has 5\. The same goes for sharing your screen\./);
    const taken = button(views(render({ screen: screen({ sharer: 'user-mei' }) }))[name], 'Share screen') ?? '';
    assert.match(taken, /disabled=""/);
    assert.match(taken, /title="Mei is sharing already"/);
    assert.ok(button(views(render({ participants: people(4) }))[name], 'Share screen'));
  }
});

test('closing the chooser is not an error; a browser or system that says no is', () => {
  assert.equal(screenErrorMessage('NotAllowedError', 'Permission denied'), null);
  assert.equal(screenErrorMessage('NotAllowedError', 'Permission denied by user'), null);
  assert.match(screenErrorMessage('NotAllowedError', 'Permission denied by system') ?? '', /system settings/);
  assert.match(screenErrorMessage('NotReadableError', '') ?? '', /Try again/);
  // Firefox and Safari: one text for "Cancel" and for every refusal.
  for (const words of ['The request is not allowed by the user agent or the platform in the current context.', 'The request is not allowed by the user agent or the platform in the current context, possibly because the user denied permission.', '']) {
    assert.equal(screenErrorMessage('NotAllowedError', words), 'Nothing was chosen, or your browser or computer did not allow it.');
  }
  assert.match(screenErrorMessage('NotAllowedError', 'Access to the feature "display-capture" is disallowed by permissions policy.') ?? '', /not allowed on this page/);
  assert.match(screenErrorMessage('NotFoundError', 'The object can not be found here.') ?? '', /system settings/);
  assert.equal(huddleErrorTitle('screen'), 'Screen not shared');
});

test('after Stop the camera button waits for the call and says so', () => {
  const v = views(render({ screen: screen({ ending: true }) }));
  for (const name of OPEN) {
    assert.match(button(v[name], 'Turn camera on') ?? '', /disabled=""/);
    assert.match(text(v[name]), /You can turn on your camera in a moment\./);
  }
});

test('a name with a space in front is said, and a long one is cut without its sentence', () => {
  const long = 'Wolfeschlegelsteinhausenbergerdorff'.repeat(2);
  for (const [name, said] of [['  Mei Tan', 'Mei'], [long, long]]) {
    for (const expanded of [false, true]) {
      const orgMembers = [{ id: 'user-mei', name }] as Props['orgMembers'];
      const v = views(render({ expanded, orgMembers, screen: screen({ sharer: 'user-mei' }) }));
      for (const view of expanded ? OPEN : ['compact-phone', 'compact-laptop']) {
        assert.ok(text(v[view]).includes(` ${said} is sharing their screen`), view);
        assert.match(v[view], new RegExp(`truncate">${said}</span>`));
        if (expanded) assert.match(v[view], new RegExp(`color:white">${said}</span>`), 'on their small tile too');
        if (!expanded) assert.ok(button(v[view], `Watch ${said}&#x27;s screen`), view);
      }
    }
  }
});
