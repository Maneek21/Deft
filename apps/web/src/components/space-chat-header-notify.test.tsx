import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { SpaceChatHeader, type NotifyLevel } from './space-chat-header';

// #769 on the new chat header: each person sets how a channel notifies them (All messages / Direct mentions only /
// Mute). On a desktop the header shows a picker for it where the mute toggle was; on a phone the same three choices
// are in More (docs-ui-polish2-mounted.test.ts opens that menu). Mute is the "nothing" level.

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
    assert.match(picker, /aria-label="Notifications for #ops"/, level);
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

test('#769: in a DM the picker is named for the person', () => {
  assert.match(select(header('all', true)), /aria-label="Notifications for Mia Chen"/);
});
