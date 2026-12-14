import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Pins on the frame (sidebar and top bar), split out of lib/theme-contrast.test.ts (170). The colour pairs they rely on
// are measured there; these hold the components to those pairs.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

test('V21 follow-up: the badges in the sidebar and the bell sit on a fill token', () => {
  // The badges the verification pass named.
  const sidebar = read('../components/sidebar.tsx');
  assert.equal((sidebar.match(/font-medium text-white px-1 flex-shrink-0"\s*style=\{\{ background: 'var\(--accent-fill\)' \}\}/g) ?? []).length, 2, 'the unread badges');
  assert.match(sidebar, /background: 'var\(--danger-fill\)'/, 'the Inbox badge');
  assert.match(read('../components/app-header.tsx'), /background: 'var\(--danger-fill\)'/, 'the bell badge');
});
