import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import ts from 'typescript';
import { MenuSelect } from './menu-select';
import { Checkbox } from './checkbox';
import { ChoiceList } from './choice-list';
import { Callout } from './callout';
<<<<<<< HEAD
import { resolve, tokensFor } from '@/ui-tests/theme-tokens';
=======
import { resolve, tokensFor } from '../../ui-tests/theme-tokens';
>>>>>>> origin/look/170-look

const options = [{ value: 'a', label: 'Alpha', description: 'First', badge: 'Default' }, { value: 'b', label: 'Beta', description: 'Second' }];
test('MenuSelect names its collapsed menu trigger and chosen value', () => {
  const html = render(createElement(MenuSelect, { value: 'a', options, onChange() {}, ariaLabel: 'Sort' }));
  for (const text of ['Alpha', 'aria-haspopup="menu"', 'aria-expanded="false"']) assert.ok(html.includes(text));
  // The accessible name carries the chosen value (final review I2, WCAG 2.5.3), not only the field.
  assert.match(html, /aria-label="Sort: Alpha"/);
  assert.doesNotMatch(html, /aria-label="Sort"/);
  // With no chosen option, the name is the field alone.
  assert.match(render(createElement(MenuSelect, { value: 'z', options, onChange() {}, ariaLabel: 'Sort' })), /aria-label="Sort"/);
});
test('Checkbox keeps a native checked input, visible label or aria-label', () => {
  const html = render(createElement(Checkbox, { checked: true, onChange() {}, label: 'Select change' }));
  for (const text of ['type="checkbox"', 'checked=""', 'Select change']) assert.ok(html.includes(text));
  assert.match(render(createElement(Checkbox, { checked: false, onChange() {}, ariaLabel: 'Select' })), /aria-label="Select"/);
});
test('ChoiceList exposes named native radios, details and badge', () => {
  const html = render(createElement(ChoiceList, { name: 'setting', ariaLabel: 'Edit setting', value: 'a', options, onChange() {} }));
  assert.match(html, /role="radiogroup"/);
  assert.equal((html.match(/type="radio"/g) ?? []).length, 2);
  assert.equal((html.match(/name="setting"/g) ?? []).length, 2);
  assert.equal((html.match(/checked=""/g) ?? []).length, 1);
  for (const text of ['Alpha', 'Beta', 'First', 'Second', 'Default']) assert.ok(html.includes(text));
});
test('ChoiceList keeps its status out of the radio\'s label, in a persistent live region (final review M6)', () => {
  const html = render(createElement(ChoiceList, { name: 'setting', ariaLabel: 'Edit setting', value: 'a', options, onChange() {}, status: 'Saved' }));
  const labels = html.match(/<label[\s\S]*?<\/label>/g) ?? [];
  assert.equal(labels.length, 2);
  for (const label of labels) assert.doesNotMatch(label, /Saved/, 'the status is not part of a radio\'s name');
  // One live region per card, present before anything is said; only the chosen card's says it.
  assert.equal((html.match(/role="status" aria-live="polite"/g) ?? []).length, 2);
  assert.match(html, /data-choice-status="a"[^>]*>Saved</);
  assert.match(html, /data-choice-status="b"[^>]*><\/span>/);
});
test('Callout announces its tone and names dismissal', () => {
  assert.match(render(<Callout tone="info" onClose={() => {}} closeLabel="Close notice">Info</Callout>), /role="status"/);
  // A static warning or error is polite (final review M2); only an urgent one interrupts.
  assert.match(render(<Callout tone="warn">Warning</Callout>), /role="status"/);
  assert.match(render(<Callout tone="error">Error</Callout>), /role="status"/);
  assert.match(render(<Callout tone="warn" urgent>Refused</Callout>), /role="alert"/);
  assert.match(render(<Callout tone="error" urgent>Failed</Callout>), /role="alert"/);
  assert.doesNotMatch(render(<Callout tone="warn">Warning</Callout>), /role="alert"/);
  assert.match(render(<Callout tone="error" onClose={() => {}}>Error</Callout>), /aria-label="Dismiss"/);
  assert.match(render(<Callout tone="info" onClose={() => {}} closeLabel="Close notice">Info</Callout>), /aria-label="Close notice"/);
});
test('shared control desktop sizes come from CSS modifiers, never min-size utilities', () => {
  const components = fileURLToPath(new URL('..', import.meta.url));
  function scan(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { scan(file); continue; }
      if (!file.endsWith('.tsx')) continue;
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      function visit(node: ts.Node) {
        if (ts.isJsxAttribute(node) && node.name.getText(source) === 'className') {
          const value = node.initializer?.getText(source) ?? '';
          if (/\bdeft-(?:btn|control|icon-button)\b/.test(value)) assert.doesNotMatch(value, /min-[hw]-\[/, file);
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
  }
  for (const folder of ['controls', 'documents', 'drive']) scan(path.join(components, folder));
});
test('final review M1: colours are tokens: no white literal on the primary pair, no hex fallback on always-defined tokens', () => {
  const components = fileURLToPath(new URL('..', import.meta.url));
  const read = (file: string) => readFileSync(path.join(components, file), 'utf8');
  for (const file of ['controls/checkbox.tsx', 'documents/new-document-menu.tsx']) {
    assert.doesNotMatch(read(file), /text-white|'white'|srgb, white/, file);
  }
  for (const file of ['documents/document-history-panel.tsx', 'documents/document-move-dialog.tsx', 'documents/posting-prompt.tsx', 'documents/space-docs-tab.tsx']) {
    assert.doesNotMatch(read(file), /var\(--(?:error|status-red), #/, file);
  }
  const css = readFileSync(path.join(components, '..', 'app', 'globals.css'), 'utf8');
  assert.match(css, /\.deft-btn-primary \{[^}]*color: var\(--on-primary-container\)/);
  assert.doesNotMatch(/\.deft-btn-primary \{[^}]*\}/.exec(css)![0], /#fff/i);
<<<<<<< HEAD
  // The tokens these rely on have a colour in both themes, also where light takes the one of :root.
  for (const theme of ['light', 'dark'] as const) for (const token of ['--on-primary-container', '--error']) {
    assert.equal(resolve(tokensFor(theme), token).length, 4, `${token} in ${theme}`);
=======
  // The tokens these rely on are a solid colour in both modes.
  for (const theme of ['light', 'dark'] as const) for (const token of ['--on-primary-container', '--error']) {
    assert.equal(resolve(tokensFor(theme), token)[3], 1, `${token} in ${theme}`);
>>>>>>> origin/look/170-look
  }
});
test('final review I5: no native select on the drive and document surfaces (the attach picker uses MenuSelect)', () => {
  const components = fileURLToPath(new URL('..', import.meta.url));
  const found: string[] = [];
  function scan(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { scan(file); continue; }
      if (!file.endsWith('.tsx') || file.endsWith('.test.tsx')) continue;
      if (/<select\b/.test(readFileSync(file, 'utf8'))) found.push(path.relative(components, file));
    }
  }
  for (const folder of ['controls', 'documents', 'drive']) scan(path.join(components, folder));
  assert.deepEqual(found, []);
  const picker = readFileSync(path.join(components, 'documents', 'document-picker.tsx'), 'utf8');
  assert.match(picker, /<MenuSelect ariaLabel="Where to look"/);
  for (const name of ['deft-btn deft-btn-ghost', 'deft-btn deft-btn-primary']) assert.ok(picker.includes(`className="${name}"`), name);
});
