import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Pins on the frame (sidebar and top bar), split out of lib/theme-contrast.test.ts (170). The colour pairs they rely on
// are measured there; these hold the components to those pairs.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

test('V21 follow-up: the badges in the sidebar and the bell sit on a fill token', () => {
  // The badges the verification pass named.
  // 170: one count for every row. What names you, and Notifications, is white on the highlight's fill; plain unread is the quiet count.
  const sidebar = read('../components/sidebar.tsx');
  const count = sidebar.slice(sidebar.indexOf('function RowCount('), sidebar.indexOf('const rowWeight'));
  assert.match(count, /deft-count \$\{forYou \? 'text-white' : ''\}[^>]*style=\{forYou \? \{ background: 'var\(--accent-fill\)' \} : undefined\}/, 'the badges in the side menu');
  assert.equal((sidebar.match(/text-white/g) ?? []).length, 3, 'white text only there, on a project\'s own colour, and in the status window');
  // 170: the bell moved into its own component, shared by the side menu and the phone's bar.
  assert.match(read('../components/notification-bell.tsx'), /text-white"\s*style=\{\{ background: 'var\(--accent-fill\)' \}\}/, 'the bell badge');
});
