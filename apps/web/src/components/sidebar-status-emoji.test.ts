import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The "Set your status" box showed the text \u{1F600} in its emoji field:
// a quoted JSX attribute is taken as written, so escapes in it are not read.
// Escapes belong in a JS string inside braces, e.g. placeholder={'\u{1F600}'}.

const sidebar = readFileSync(new URL('./sidebar.tsx', import.meta.url), 'utf8');

test('no quoted JSX attribute in the sidebar carries a \\u escape', () => {
  const quotedWithEscape = sidebar.match(/\s[a-zA-Z-]+="[^"\n]*\\u[{0-9a-fA-F][^"\n]*"/g) ?? [];
  assert.deepEqual(quotedWithEscape, []);
});

test('the status emoji field still offers an emoji as its placeholder', () => {
  assert.ok(/placeholder=\{'\\u\{1F600\}'\}/.test(sidebar), "expected placeholder={'\\u{1F600}'} in sidebar.tsx");
});
