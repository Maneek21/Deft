import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Pins on Tasks, split out of lib/theme-contrast.test.ts (170). The colour pairs they rely on
// are measured there; these hold the components to those pairs.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const css = read('../app/globals.css');

test('V21 review: the task table focus ring is solid', () => {
  assert.doesNotMatch(css, /outline: 2px solid color-mix\(in srgb, var\(--accent\) 55%, transparent\)/, 'the task table ring is solid');
});
