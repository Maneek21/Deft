import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
