import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Pins on the chat header, split out of lib/theme-contrast.test.ts (170). The colour pairs they rely on
// are measured there; these hold the components to those pairs.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

const header = read('../components/space-chat-header.tsx');

test('the quiet lines under the channel name use the colour measured for them, at full opacity', () => {
  assert.match(header, /leading-\[16px\][^"]*" style=\{\{ color: 'var\(--outline\)' \}\} title=\{topic\}>/);
  assert.match(header, /<p className="truncate text-\[12px\] leading-\[16px\]" style=\{\{ color: 'var\(--outline\)' \}\}\s*title=\{spaceDescription\}>/);
});

test('the channel name is a place title, and Chat and Docs are the shared tabs (170)', () => {
  assert.match(header, /<h2\s+className=\{`deft-place-title /);
  assert.match(header, /<SegmentedTabs label="Chat and documents" items=\{TABS\} value=\{activeTab\} onChange=\{onTab\} \/>/);
});

test('Catch up has a plain icon and no fill of its own: the one solid button in Chat is Send (170)', () => {
  assert.doesNotMatch(header, /Sparkles|accent-fill|accent-muted/);
  assert.match(header, /<History /);
});
