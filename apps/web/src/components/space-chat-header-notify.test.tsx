import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { SpaceChatHeader, type NotifyLevel } from './space-chat-header';

// #769 on the new chat header: each person sets how a channel notifies them (All messages / Direct mentions only /
// Mute). On a desktop the header shows a picker for it where the mute toggle was; on a phone the same three choices
// are in More (docs-ui-polish2-mounted.test.ts opens that menu). Mute is the "nothing" level.
// Review r4: the desktop picker is an icon pill, the same box as the mute toggle it replaced (deft-pill-icon), with the
// real select laid invisibly over it. Its icon is the level: a bell (All messages), an @ (Direct mentions only), a
// crossed bell (Mute). Its name and tooltip say what it is and the level: "Channel alerts: Direct mentions only".

const header = (level: NotifyLevel, isDm = false) => renderToStaticMarkup(
  <SpaceChatHeader isDm={isDm} name={isDm ? 'Mia Chen' : 'ops'} activeTab="chat" onTab={() => {}}
    pinCount={0} memberCount={3} onMembers={() => {}}
    notifyLevel={level} onNotifyLevel={() => {}}
    recapLoading={false} onCatchUp={() => {}} showKnowledge={false} onToggleKnowledge={() => {}} />,
);

const select = (html: string) => /<select[^>]*>[\s\S]*?<\/select>/.exec(html)?.[0] ?? '';

test('#769: the header shows the channel\'s notification picker, with the current level chosen', () => {
  for (const level of ['all', 'mentions', 'nothing'] as const) {
    const picker = select(header(level));
    const label = { all: 'All messages', mentions: 'Direct mentions only', nothing: 'Mute' }[level];
    assert.match(picker, new RegExp(`aria-label="Channel alerts: ${label}"`), level);
    const options = [...picker.matchAll(/<option value="([^"]+)"( selected="")?>([^<]+)<\/option>/g)].map((m) => [m[1], m[3], Boolean(m[2])]);
    assert.deepEqual(options, [
      ['all', 'All messages', level === 'all'],
      ['mentions', 'Direct mentions only', level === 'mentions'],
      ['nothing', 'Mute', level === 'nothing'],
    ], level);
  }
});

test('#769: the mute toggle is gone; a muted channel marks its picker', () => {
  assert.doesNotMatch(header('all'), /title="(?:Un)?[Mm]ute channel"/);
  const muted = header('nothing');
  assert.doesNotMatch(muted, /title="(?:Un)?[Mm]ute channel"/);
  assert.match(muted, /<label[^>]*data-muted="true"/, 'a muted channel marks its picker (the crossed bell, in red)');
  assert.doesNotMatch(header('mentions'), /data-muted="true"/);
});

test('#769: in a DM the picker is named for the conversation', () => {
  assert.match(select(header('mentions', true)), /aria-label="Alerts: Direct mentions only"/);
  assert.doesNotMatch(header('mentions', true), /Channel alerts/);
});

const pill = (html: string) => /<label\b[^>]*>[\s\S]*?<\/label>/.exec(html)?.[0] ?? '';
const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

test('#769 r4: the desktop picker is an icon pill (the old toggle\'s box) whose icon and tooltip are the level', () => {
  for (const [level, icon, label] of [['all', 'bell', 'All messages'], ['mentions', 'at-sign', 'Direct mentions only'], ['nothing', 'bell-off', 'Mute']] as const) {
    const html = pill(header(level));
    const open = /<label\b[^>]*>/.exec(html)![0];
    const classes = (attr(open, 'class') ?? '').split(/\s+/);
    for (const name of ['deft-pill', 'deft-pill-icon', 'relative']) assert.ok(classes.includes(name), `${level}: the pill has ${name}`);
    assert.ok(classes.some((name) => name.startsWith('focus-within:outline')), `${level}: the pill rings while its select has focus`);
    assert.equal(attr(open, 'title'), `Channel alerts: ${label}`, `${level}: the tooltip says the level`);
    const icons = [...html.matchAll(/<svg\b[^>]*>/g)].map((m) => attr(m[0], 'data-icon'));
    assert.deepEqual(icons, [icon], `${level}: one icon, the level's`);
    const selectTag = /<select\b[^>]*>/.exec(html)![0];
    const selectClasses = (attr(selectTag, 'class') ?? '').split(/\s+/);
    for (const name of ['absolute', 'inset-0', 'opacity-0']) assert.ok(selectClasses.includes(name), `${level}: the select lies over the pill (${name})`);
    assert.doesNotMatch(html, /<span\b/, `${level}: no visible text in the pill`);
  }
});
