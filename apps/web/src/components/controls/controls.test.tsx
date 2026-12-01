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
test('Callout announces its tone and names dismissal', () => {
  assert.match(render(<Callout tone="info" onClose={() => {}} closeLabel="Close notice">Info</Callout>), /role="status"/);
  assert.match(render(<Callout tone="warn">Warning</Callout>), /role="alert"/);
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
