/**
 * Who is acting (170): a person is a circle, an agent is a rounded square with
 * Deft's slash, Defty wears that square reversed, and a channel webhook has a
 * plug. Which one it is comes from the server (the sender's kind and Defty's
 * user id), never from a name.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AIBadge } from '@/components/ai-badge';
import { BrandSlash } from '@/components/brand/brand-slash';
import { DeftyWorkingIndicator } from '@/components/defty-working-indicator';
import { PersonAvatar } from '@/components/person-avatar';
import { agentStateLabel, agentStatesByUser, currentAgentState } from '@/lib/agent-state';
import { messageSender } from '@/lib/message-sender';

type Props = Parameters<typeof PersonAvatar>[0];
const draw = (props: Props) => renderToStaticMarkup(createElement(PersonAvatar, props));
/** The letters a reader sees. */
const letters = (html: string) => [...html.matchAll(/>([^<]+)</g)].map((match) => match[1]).join('');
const SLASH = /<path d="([^"]+)"/.exec(renderToStaticMarkup(createElement(BrandSlash)))![1]!;
const hasSlash = (html: string) => html.includes(SLASH);
const radius = (html: string) => /rounded-(full|\[\d+px\])/.exec(html)?.[1];
const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

test('an agent is a rounded square: the brand slash and its initial at 32px, the slash alone at 20px', () => {
  const large = draw({ name: 'Forge', kind: 'agent', size: 32 });
  assert.equal(radius(large), '[10px]');
  assert.ok(hasSlash(large), 'the drawn slash, not a typed one');
  assert.equal(letters(large), 'F');
  assert.match(large, /var\(--font-mono\)/, 'the initial is in mono');
  assert.match(large, /background:var\(--agent-square-bg\)/);
  assert.match(large, /color:var\(--agent-square-fg\)/);

  const small = draw({ name: 'Forge', kind: 'agent', size: 20 });
  assert.equal(radius(small), '[6px]');
  assert.ok(hasSlash(small));
  assert.equal(letters(small), '', 'never a letter alone: projects use a square with a letter');
  // 24px is the smallest square that still has room for the letter.
  assert.equal(letters(draw({ name: 'Forge', kind: 'agent', size: 24 })), 'F');
});

test("an agent's own picture is cropped to the same square, a person's to a circle", () => {
  const agent = draw({ name: 'Forge', kind: 'agent', avatarUrl: '/forge.png', size: 32 });
  assert.match(agent, /<img /);
  assert.equal(radius(agent), '[10px]');
  assert.match(agent, /object-cover/);
  assert.equal(radius(draw({ name: 'Forge', kind: 'agent', avatarUrl: '/forge.png', size: 20 })), '[6px]');
  assert.equal(radius(draw({ name: 'Nadia', kind: 'human', avatarUrl: '/nadia.png', size: 32 })), 'full');
});

test('Defty wears the square reversed, told by its id and never by its name', () => {
  const defty = draw({ name: 'Defty', kind: 'agent', isDefty: true, size: 32 });
  assert.equal(radius(defty), '[10px]');
  assert.ok(hasSlash(defty));
  assert.match(defty, /background:var\(--defty-square-bg\)/);
  assert.match(defty, /color:var\(--defty-square-fg\)/);
  // Defty is an agent wherever it is known to be Defty, also where no kind came along.
  assert.match(draw({ name: 'Scout', isDefty: true, size: 32 }), /--defty-square-bg/);
  // A connected agent that calls itself Defty is an ordinary agent.
  assert.match(draw({ name: 'Defty', kind: 'agent', size: 32 }), /--agent-square-bg/);
});

test('a person named "Defty" is a person', () => {
  const person = draw({ name: 'Defty', kind: 'human', size: 32 });
  assert.equal(radius(person), 'full');
  assert.equal(letters(person), 'D');
  assert.ok(!hasSlash(person));
  assert.doesNotMatch(person, /--(agent|defty)-square/);
});

test('a channel webhook has a plug: no slash, no letter, not an agent square', () => {
  const hook = draw({ name: 'Deploys', kind: 'system', size: 36 });
  assert.match(hook, /lucide-plug/);
  assert.ok(!hasSlash(hook));
  assert.equal(letters(hook), '');
  assert.doesNotMatch(hook, /--(agent|defty)-square|--person-tint/);
});

test('initials are the first whole character of a name in any script', () => {
  const initial = (name: string) => letters(draw({ name, kind: 'human' }));
  assert.equal(initial('nadia'), 'N');
  assert.equal(initial('  Omar'), 'O');
  assert.equal(initial('Élodie'), 'É', 'one accented letter');
  assert.equal(initial('Élodie'.normalize('NFD')).normalize('NFC'), 'É', 'a letter and its accent stay together');
  assert.equal(initial('李雷'), '李');
  assert.equal(initial('𠮷野'), '𠮷', 'a character beyond the basic plane is not cut in half');
  assert.equal(initial('निशा'), 'नि', 'a vowel sign stays with its letter');
  assert.equal(initial('👩‍🚀 Ana'), '👩‍🚀', 'a joined emoji is one character');
  assert.equal(initial('ßen'), 'ß', 'a capital that would become two letters is left alone');
  assert.equal(initial(''), 'U');
  assert.equal(letters(draw({ name: '李雷', kind: 'agent', size: 32 })), '李');
  assert.equal(letters(draw({ name: 'Nadia Khan', initials: 'nk' })), 'NK');
  assert.equal(letters(draw({ name: 'x', initials: '𠮷野家' })), '𠮷野');
});

test('no letter is smaller than 11px, whatever size the caller asks for', () => {
  const callers: Props[] = [
    { name: 'Nadia', size: 14 }, { name: 'Nadia', size: 16, fontSize: 9 }, { name: 'Nadia', size: 24, fontSize: 10 },
    { name: 'Forge', kind: 'agent', size: 24, fontSize: 9 }, { name: 'Forge', kind: 'agent', size: 24 },
  ];
  for (const props of callers) {
    const size = Number(/font-size:(\d+(?:\.\d+)?)px/.exec(draw(props))?.[1]);
    assert.ok(size >= 11, `${JSON.stringify(props)}: ${size}px`);
  }
});

test('beside a written name an avatar is silent; standing alone it says its name once', () => {
  const senders: Props[] = [
    { name: 'Nadia', kind: 'human' }, { name: 'Forge', kind: 'agent' }, { name: 'Defty', kind: 'agent', isDefty: true },
    { name: 'Deploys', kind: 'system' }, { name: 'Nadia', avatarUrl: '/nadia.png' }, { name: 'Forge', kind: 'agent', avatarUrl: '/forge.png' },
  ];
  const avatarTag = (props: Props) => /<[^>]*data-avatar[^>]*>/.exec(draw(props))![0];
  for (const props of senders) {
    const beside = avatarTag(props);
    assert.match(beside, /aria-hidden="true"/, JSON.stringify(props));
    assert.doesNotMatch(beside, /title=|aria-label=|role=|alt="[^"]/, JSON.stringify(props));

    const alone = avatarTag({ ...props, title: props.name! });
    assert.doesNotMatch(alone, /aria-hidden/);
    assert.match(alone, new RegExp(props.avatarUrl ? `alt="${props.name}"` : `role="img" aria-label="${props.name}"`));
  }
});

test('tints come from the tokens, stay with a name, and use all six', () => {
  const tint = (name: string) => {
    const html = draw({ name, kind: 'human' });
    const bg = /background:var\(--person-tint-(\d)-bg\)/.exec(html)?.[1];
    assert.equal(/color:var\(--person-tint-(\d)-fg\)/.exec(html)?.[1], bg, 'text from the same pair');
    return bg;
  };
  assert.equal(tint('Nadia'), tint('Nadia'));
  const seen = new Set(Array.from({ length: 200 }, (_, i) => tint(`Person ${i}`)));
  assert.deepEqual([...seen].sort(), ['1', '2', '3', '4', '5', '6']);
  assert.doesNotMatch(source('../components/person-avatar.tsx'), /#[0-9a-f]{3,8}\b|rgba?\(|text-white/i, 'no colour of its own');
});

test('the tag says Agent', () => {
  const html = renderToStaticMarkup(createElement(AIBadge, {}));
  assert.equal(letters(html), 'Agent');
  assert.doesNotMatch(html, /text-\[(?:[0-9]|10)px\]/, 'at 11px or more');
});

test('a message is from a person, an agent, Defty or a webhook by what the server says', () => {
  const defty = 'defty-id';
  const from = (message: Parameters<typeof messageSender>[0]) => messageSender(message, defty);
  assert.deepEqual(from({ user_id: 'u1', user_kind: 'human' }), { kind: 'human', isDefty: false, isAgent: false });
  assert.deepEqual(from({ user_id: 'a1', user_kind: 'agent' }), { kind: 'agent', isDefty: false, isAgent: true });
  assert.deepEqual(from({ user_id: defty, user_kind: 'agent' }), { kind: 'agent', isDefty: true, isAgent: true });
  assert.deepEqual(from({ user_id: 'h1', user_kind: 'system' }), { kind: 'system', isDefty: false, isAgent: false });
  // An answer from before messages carried a kind: only the server's own mark counts.
  assert.deepEqual(from({ user_id: 'a1', metadata: { is_agent_reply: true } }), { kind: 'agent', isDefty: false, isAgent: true });
  assert.deepEqual(from({ user_id: 'u1', metadata: null }), { kind: 'human', isDefty: false, isAgent: false });
  // With no Defty id known, nobody is taken for Defty.
  assert.equal(messageSender({ user_id: 'u1', user_kind: 'human' }, null).isDefty, false);
});

test('a paused, a stopped and an over-budget agent each say so; a working one says nothing', () => {
  const working = { is_active: true, unhealthy: false, daily_cost_cents: 20, daily_budget_cents: 10_000 };
  assert.equal(agentStateLabel(working), null);
  assert.equal(agentStateLabel({ ...working, is_active: false }), 'Paused');
  assert.equal(agentStateLabel({ ...working, unhealthy: true }), 'Stopped');
  // The server stops the agent's own work as soon as the day's cost reaches the budget.
  assert.equal(agentStateLabel({ ...working, daily_cost_cents: 9_999 }), null);
  assert.equal(agentStateLabel({ ...working, daily_cost_cents: 10_000 }), 'Over budget');
  assert.equal(agentStateLabel({ ...working, daily_cost_cents: 0, daily_budget_cents: 0 }), 'Over budget');
  // Resuming a stopped agent does not start it, so Stopped is said first, as on the agents page.
  assert.equal(agentStateLabel({ ...working, is_active: false, unhealthy: true, daily_cost_cents: 10_000 }), 'Stopped');
  assert.equal(agentStateLabel({ ...working, is_active: false, daily_cost_cents: 10_000 }), 'Paused');
  // Facts that did not arrive are not guessed.
  assert.equal(agentStateLabel({}), null);
  assert.equal(agentStateLabel({ daily_cost_cents: 5 }), null);
  assert.deepEqual([...agentStatesByUser([
    { user_id: 'a1', ...working }, { user_id: 'a2', ...working, is_active: false }, { user_id: 'a3', ...working, unhealthy: true },
  ])], [['a1', null], ['a2', 'Paused'], ['a3', 'Stopped']]);
});

test('a resumed or recovered agent is not called Paused or Stopped from an older list', () => {
  const working = { is_active: true, unhealthy: false, daily_cost_cents: 0, daily_budget_cents: 10_000 };
  const now = agentStatesByUser([{ user_id: 'resumed', ...working }, { user_id: 'over', ...working, daily_cost_cents: 10_000 }, { user_id: 'unsaid' }]);
  assert.equal(currentAgentState(now, 'resumed', { is_active: false }), null);
  assert.equal(currentAgentState(now, 'resumed', { is_active: true, unhealthy: true }), null);
  assert.equal(currentAgentState(now, 'over', { is_active: true }), 'Over budget');
  // Not in the newer list, or nothing said of it there: the older facts are all there is.
  assert.equal(currentAgentState(now, 'unsaid', { is_active: false }), 'Paused');
  assert.equal(currentAgentState(new Map(), 'resumed', { is_active: true, unhealthy: true }), 'Stopped');
});

test("Defty's working line shows Defty's square and not the highlight colour", () => {
  const html = renderToStaticMarkup(createElement(DeftyWorkingIndicator));
  assert.match(html, /--defty-square-bg/);
  assert.ok(hasSlash(html));
  assert.doesNotMatch(html, /var\(--(primary|accent|hl)/);
  assert.equal(letters(html), 'Defty is reading the conversation…');
});

test('the chat files have no violet of their own, and white text only on the fill', () => {
  const VIOLET = /#(?:6A59E0|6756E0|7C6BF0|9080FA|C8BFFF|5F4EDB|5B49D6|5B4ACF|9A8CFB|A99EFC|9D8FF7|6F5EEA|7056dc|6366f1|8b5cf6)\b|rgba?\(\s*(?:144,\s*128,\s*250|124,\s*107,\s*240|106,\s*89,\s*224|99,\s*102,\s*241|139,\s*92,\s*246)/gi;
  const WHITE = /text-white|'white'|'#fff(?:fff)?'/gi;
  for (const file of ['rich-composer.tsx', 'space-chat.tsx', 'thread-panel.tsx', 'person-avatar.tsx']) {
    const text = source(`../components/${file}`);
    assert.deepEqual(text.match(VIOLET) ?? [], [], file);
    for (const match of text.matchAll(WHITE)) {
      // The fill is on the same control, a few lines away at most.
      const around = text.slice(match.index - 700, match.index + 250);
      assert.match(around, /--accent-fill/, `${file}:${text.slice(0, match.index).split('\n').length}`);
    }
  }
});

test('chat and the sidebar never read a name to decide who is an agent', () => {
  for (const file of ['space-chat.tsx', 'thread-panel.tsx', 'sidebar.tsx', 'person-avatar.tsx']) {
    const text = source(`../components/${file}`);
    assert.doesNotMatch(text, /name\s*===\s*'(?:Defty|Deft)'/, file);
    assert.doesNotMatch(text, />\s*(?:BOT|AI)\s*</, `${file}: one word, Agent`);
  }
});

test('the squares have the drawing\'s sizes', () => {
  const at = (size: number) => {
    const html = draw({ name: 'Forge', kind: 'agent', size });
    return { text: /font-size:(\d+)px/.exec(html)?.[1], corner: /rounded-\[(\d+)px\]/.exec(html)?.[1], letter: letters(html) };
  };
  assert.deepEqual(at(32), { text: '14', corner: '10', letter: 'F' });
  assert.deepEqual(at(24), { text: '11', corner: '6', letter: 'F' });
  assert.deepEqual(at(22), { text: '11', corner: '6', letter: '' });
});

test('every place that knows an agent also knows Defty, by id', () => {
  for (const file of ['mention-autocomplete', 'create-dm-modal', 'space-members-panel', 'user-profile-card', 'documents/principal-picker', 'documents/document-share-dialog', 'calendar/event-detail-modal']) {
    const text = source(`../components/${file}.tsx`);
    const avatars = text.match(/<PersonAvatar [^>]*kind=[^>]*>/g) ?? [];
    assert.ok(avatars.length > 0, file);
    // The people's half of the mention list holds no agent.
    for (const avatar of avatars.filter((tag) => !(file === 'mention-autocomplete' && tag.includes('member.')))) {
      assert.match(avatar, /isDefty=/, `${file}: ${avatar}`);
    }
    assert.match(text, /deftyUserId|defty_user_id/, file);
  }
});
