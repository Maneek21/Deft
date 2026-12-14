import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { SpaceChatHeader, type NotifyLevel } from './space-chat-header';

function header(name: string, isDm: boolean, level: NotifyLevel) {
  return renderToStaticMarkup(<SpaceChatHeader name={name} isDm={isDm} activeTab="docs" onTab={() => {}}
    pinCount={123} pinsOpen={false} onTogglePins={() => {}} memberCount={4567} onMembers={() => {}} notifyLevel={level} onNotifyLevel={() => {}}
    recapLoading showKnowledge onCatchUp={() => {}} onToggleKnowledge={() => {}} />);
}

test('R2: channel and DM pickers expose exactly one selected value for every saved level, even with hostile names', () => {
  const name = 'Cedar & "Birch" <img src=x onerror=alert(1)>';
  for (const isDm of [false, true]) {
    for (const level of ['all', 'mentions', 'nothing'] as const) {
      const html = header(name, isDm, level);
      const selects = [...html.matchAll(/<select\b[^>]*>[\s\S]*?<\/select>/g)].map(match => match[0]);
      assert.equal(selects.length, 1, 'one desktop picker, with the phone alternatives rendered only in More');
      const label = { all: 'All messages', mentions: 'Mentions only', nothing: 'Mute' }[level];
      assert.ok(selects[0]!.includes(`aria-label="${isDm ? 'Alerts' : 'Channel alerts'}: ${label}"`));
      const selected = [...selects[0]!.matchAll(/<option\b([^>]*)>/g)]
        .filter(match => /\bselected=""/.test(match[1]!));
      assert.equal(selected.length, 1);
      assert.ok(selected[0]![1]!.includes(`value="${level}"`), `${isDm ? 'DM' : 'channel'}: ${level}`);
      assert.doesNotMatch(html, /<img\b|<script\b/, 'the supplied name stays text');
      assert.doesNotMatch(html, /title="(?:Mute|Unmute) channel"/, 'no separate mute toggle');
    }
  }
});

test('R2/R5: a saved mentions preference is visually unmuted, and only nothing marks the picker muted in a DM', () => {
  for (const level of ['all', 'mentions', 'nothing'] as const) {
    const html = header('Nori Vale', true, level);
    assert.equal(/<label[^>]*data-muted="true"/.test(html), level === 'nothing', level);
    assert.match(html, /aria-label="Alerts: /);
    assert.doesNotMatch(html, /Channel alerts/);
  }
});
