import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import * as jsx from 'react/jsx-runtime';
import ts from 'typescript';

test('a failed clip offers a next step even when an older error contains a file path', () => {
  const source = readFileSync(new URL('../src/components/clip-card.tsx', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    fileName: 'clip-card.tsx',
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  // Supply a previously fetched clip without running the audio or network effects.
  const clip = { status: 'failed', error: 'ENOENT: cannot open /synthetic/clips/sample.webm' };
  const modules = {
    'react/jsx-runtime': jsx,
    react: {
      useState: initial => [initial === null ? clip : initial, assert.fail],
      useRef: current => ({ current }), useCallback: fn => fn, useEffect: () => {},
    },
    'lucide-react': { AlertTriangle: () => null },
    '@/lib/api': {}, '@/lib/session-writer': {}, './chat-load-error': {},
  };
  const card = {};
  new Function('exports', 'require', outputText)(card, name => modules[name]);
  const html = renderToStaticMarkup(card.ClipCard({ clipId: 'sample' }));
  assert.doesNotMatch(html, /ENOENT|synthetic/);
  assert.match(html, /record and send the clip again/i);
});
