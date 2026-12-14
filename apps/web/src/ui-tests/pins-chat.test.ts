import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MESSAGE_TEXT } from '../components/message-text';
import { formatDayLabel, setUserTimezone } from '../lib/time';

// Pins on the chat timeline, split out of lib/theme-contrast.test.ts (170). The colour pairs they rely on
// are measured there; these hold the components to those pairs.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

test('DOCS-UI verify2 V21: the chat day divider uses the pair measured for it', () => {
  const chat = read('../components/space-chat.tsx');
  // The day divider ("Today") is --outline text, not the --outline-variant border colour (1.98 dark, 1.46 light).
  // Pinned to the measured pair: the span's only colour is --outline, at full opacity, with nothing faded around it.
  const divider = chat.slice(chat.indexOf('{showDaySeparator && ('), chat.indexOf('{formatDayLabel(msg.created_at)}'));
  assert.ok(divider.length > 0 && divider.length < 600, 'the day divider');
  assert.deepEqual([...divider.matchAll(/(?<![-\w])color\s*:\s*([^,}\n]+)/g)].map((m) => m[1]!.trim()), ["'var(--outline)'"], 'its only colour');
  assert.doesNotMatch(divider, /opacity|text-\[(?:#|var|rgb|color)|text-(?:white|black|gray|slate|zinc|neutral)|\/\d{1,2}\b/, 'no opacity, colour utility or alpha modifier');
  assert.doesNotMatch(chat, /color: 'var\(--outline-variant\)'/, 'no text in the border colour');
});

test('the jump-to-latest pill is highlight text on a white card, the pair measured for links: Send is the one solid button', () => {
  assert.match(read('../components/jump-to-latest-pill.tsx'), /background: 'var\(--surface-container\)', color: 'var\(--primary\)'/);
});

const CHAT = ['space-chat', 'space-chat-header', 'thread-panel', 'rich-composer', 'huddle-overlay', 'space-members-panel', 'create-space-modal', 'browse-spaces-modal',
  'create-dm-modal', 'pinned-messages', 'saved-messages', 'scheduled-panel', 'forward-dialog', 'clip-card', 'clip-recorder', 'reminder-card', 'plan-approval', 'plan-progress',
  'mention-autocomplete', 'slash-command-autocomplete', 'task-autocomplete', 'emoji-picker', 'agent-message-blocks', 'public-space-preview', 'chat-load-error', 'jump-to-latest-pill'];

test('170: Chat has no text under 11px, no colour of its own, no sparkles and no uppercase label', () => {
  for (const name of CHAT) {
    const source = read(`../components/${name}.tsx`);
    assert.doesNotMatch(source, /text-\[(?:[0-9]|10)px\]|text-\[0\.(?:[0-5]\d*|6[0-7]\d*)rem\]|fontSize(?:: | = )(?:[0-9]|10)\b/, `${name}: text under 11px`);
    assert.doesNotMatch(source, /'#[0-9a-fA-F]{3,8}'|, ?#[0-9a-fA-F]{3,8}\)/, `${name}: a raw colour`);
    assert.doesNotMatch(source, /\bSparkles\b/, `${name}: sparkles`);
    assert.doesNotMatch(source, /className="[^"]*\buppercase\b/, `${name}: an uppercase label`);
  }
});

test('170: a message is 14px on 21px and at most 75 characters wide, in a channel, a thread and a preview', () => {
  // One set of classes for all of them, so a message looks the same wherever it is read.
  assert.match(MESSAGE_TEXT, /^max-w-\[75ch\] whitespace-pre-wrap break-words text-\[14px\] leading-\[21px\] /);
  for (const [name, bodies] of [['space-chat', 2], ['thread-panel', 1], ['public-space-preview', 1]] as const) {
    assert.equal(read(`../components/${name}.tsx`).split('className={MESSAGE_TEXT}').length - 1, bodies, name);
  }
});

test('170: a day is written as words are: "Sunday, Dec 6"', () => {
  setUserTimezone('UTC');
  assert.equal(formatDayLabel('2020-12-06T12:00:00.000Z'), 'Sunday, Dec 6');
});

test('170: what can be pressed in a message has the edge of a button, not the paler one of a panel', () => {
  const chat = read('../components/space-chat.tsx') + read('../components/thread-panel.tsx');
  const cards = [...chat.matchAll(/<(?:ProtectedDownload|a)\s[^>]*?style=\{\{ border: '([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(cards, Array(3).fill('1px solid var(--outline-variant)'), 'a file in a channel, a link card, a file in a thread');
});

test('170: a name tagged while typing has the pair it has once sent', () => {
  const pair = /background:var\(--accent-subtle\);color:var\(--(?:primary|accent)\)/;
  assert.match(read('../components/rich-composer.tsx'), pair);
  assert.match(read('../lib/chat-links.ts'), pair);
  const css = read('../app/globals.css');
  assert.equal(/--primary: ([^;]+);/.exec(css)?.[1], /--accent: ([^;]+);/.exec(css)?.[1], 'both names are the highlight text');
});
