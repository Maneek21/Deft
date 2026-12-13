import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import ts from 'typescript';

// Exercise the attachment rows without loading the chat client or its effects.
const source = ts.createSourceFile('space-chat.tsx',
  readFileSync(new URL('../src/components/space-chat.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest);
const rows = [];
function collect(node) {
  if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === 'MessageFiles') {
    rows.push(node.getText(source));
  }
  ts.forEachChild(node, collect);
}
collect(source);
const helpers = source.statements.filter(node => ts.isFunctionDeclaration(node)
  && ['isImageType', 'MessageFiles'].includes(node.name?.text)).map(node => node.getText(source));

test('main chat closes only the picture whose address was revoked in either layout', () => {
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const { outputText } = ts.transpileModule(`${helpers.join('\n')}\nconst row = ${row};`, {
      compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
    });
    let open = null;
    const setLightboxSrc = next => { open = typeof next === 'function' ? next(open) : next; };
    const msg = { files: [{ id: 'picture', type: 'image/png' }], content: '' };
    const render = new Function('React', 'ProtectedImage', 'msg', 'getEmbeddedFiles', 'setLightboxSrc',
      outputText + '\nreturn row.type(row.props);');
    const [image] = render(React, 'img', msg, () => [], setLightboxSrc).props.children;
    image.props.onOpen('blob:current');
    assert.equal(open, 'blob:current');
    image.props.onRevoke?.('blob:previous');
    assert.equal(open, 'blob:current');
    image.props.onRevoke?.('blob:current');
    assert.equal(open, null);
  }
});
