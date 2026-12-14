import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Pins on the chat header, split out of lib/theme-contrast.test.ts (170). The colour pairs they rely on
// are measured there; these hold the components to those pairs.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

test('DOCS-UI verify2 V21: the channel description and the Chat / Docs tabs use the pairs measured for them', () => {
  // The channel description is --outline at full opacity (was --on-surface-variant at .7: 3.52 light). Polish2 D1: the header is its own component.
  const header = read('../components/space-chat-header.tsx');
  assert.match(header, /<p className="text-\[11px\] truncate" style=\{\{ color: 'var\(--outline\)' \}\}\s*title=\{spaceDescription\}>/);
  // The Chat / Docs tabs are the shared active pill (white on --primary-container) when selected.
  const tab = header.slice(header.indexOf("{(['chat', 'docs'] as const).map((tab) => ("), header.indexOf("{tab === 'chat' ? 'Chat' : 'Docs'}"));
  // The active-pill class does the styling: deft-pill plus data-active; nothing overrides it while active.
  assert.match(tab, /className="deft-pill[ "]/, 'the tab is a deft-pill');
  assert.match(tab, /data-active=\{activeTab === tab\}/);
  assert.match(tab, /style=\{activeTab === tab \? undefined : \{ color: 'var\(--on-surface-variant\)' \}\}/, 'inline colour only while inactive');
  assert.doesNotMatch(tab, /opacity|background|text-\[(?:#|var|rgb)|text-(?:white|black)|bg-/, 'no other colour, fill or opacity');
});
