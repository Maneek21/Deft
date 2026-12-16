import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { personName } from '../lib/person-name';

// How a panel of Chat stands with the room behind it (170), without a browser; chat-hands-mounted.test.ts tabs through the real page.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');

test('one rule says that a panel fills the screen: the panels and the room behind them change at the same width', async (t) => {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: `
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { SidePanelPlace } from './src/components/side-panel-place';
      import { KnowledgePanel } from './src/components/knowledge-panel';
      import { JumpToLatestPill } from './src/components/jump-to-latest-pill';
      function Room() {
        const [lies, setLies] = useState('beside');
        return <div id="room"><p>{lies}</p><JumpToLatestPill onClick={() => {}} besidePanel={lies === 'over'} />
          <SidePanelPlace onLies={setLies} behind={window.behind}><KnowledgePanel spaceId="s1" onClose={() => {}} /></SidePanelPlace></div>;
      }
      createRoot(document.getElementById('root')).render(<Room />);` },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"test"' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  // The window, the room beside the sidebar, how the panel stands, whether it fills the screen.
  for (const [width, room, stands, fills] of [[1440, 1190, 'beside', false], [1280, 1030, 'over', false], [1024, 774, 'over', false], [820, 570, 'covers', false], [768, 768, 'over', false], [767, 767, 'covers', true], [740, 740, 'covers', true], [390, 390, 'covers', true]] as const) {
    const window = new Window({ url: 'http://127.0.0.1/', width, height: 800, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    t.after(() => window.happyDOM.close());
    window.console.timeStamp = () => {};
    window.document.body.innerHTML = '<div id="root"></div>';
    window.behind = width === 1280;
    Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return (this as HTMLElement).id === 'room' ? room : 0; } });
    window.eval('var process = { env: {} };');
    window.eval(result.outputFiles[0].text);
    const seen = () => {
      const place = window.document.querySelector('[data-side-panel]');
      return [window.document.querySelector('p')?.textContent, /\bfixed inset-0\b/.test(place?.firstElementChild?.className ?? '')];
    };
    for (let i = 0; i < 100 && JSON.stringify(seen()) !== JSON.stringify([stands, fills]); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(seen(), [stands, fills], `${width}px`);
    assert.equal(window.document.querySelector('[data-side-panel]').hasAttribute('inert'), width === 1280, 'a panel under another one cannot be reached');
    // "Jump to latest" is centred in what the panel leaves.
    assert.equal(window.document.querySelector('button').className.includes('md:left-[calc(50%-200px)]'), stands === 'over', `${width}px, the pill`);
  }
});

test('a person without a name that can be seen has words to read out; any other name is left as it is', () => {
  for (const name of ['', '   ', '\u200B\u200D', '\u3164', '\u2060\uFEFF\u00A0', '\u034F', null, undefined]) assert.equal(personName(name), 'Unnamed person', JSON.stringify(name));
  for (const name of ['Mei Tan', ' Lee ', 'محمد', 'नेहा', '李', '🚀', 'a\u200Bb']) assert.equal(personName(name), name);
});
