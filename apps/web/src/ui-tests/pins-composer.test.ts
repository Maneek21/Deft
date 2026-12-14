import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Pins on the message box, split out of lib/theme-contrast.test.ts (170). The colour pairs they rely on
// are measured there; these hold the components to those pairs.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

test('V21 review: the composer\'s active controls use --primary on --accent-subtle', () => {
  const composer = read('../components/rich-composer.tsx');
  // The composer's active controls use the pair measured above.
  assert.equal((composer.match(/editor\.isActive\('[A-Za-z]+'\) \? 'var\(--primary\)'/g) ?? []).length, 9, 'the sheet\'s active labels');
  assert.equal((composer.match(/editor\.isActive\('[A-Za-z]+'\) \? 'var\(--accent-subtle\)'/g) ?? []).length, 9, 'the sheet\'s active tint');
  assert.match(composer, /color: active \? 'var\(--primary\)' : 'var\(--outline\)',\s*background: active \? 'var\(--accent-subtle\)'/, 'the toolbar button');
});

test('DOCS-UI verify2 V21: the composer sheet\'s section labels are --outline at full opacity', () => {
  // The composer sheet's section labels are --outline at full opacity.
  const composer = read('../components/rich-composer.tsx');
  for (const label of ['Work', 'Insert', 'Format']) {
    assert.match(composer, new RegExp(`className="px-1 pb-2 text-\\[0\\.6875rem\\] font-semibold uppercase tracking-wider" style=\\{\\{ color: 'var\\(--outline\\)' \\}\\}>${label}</div>`), label);
  }
});
