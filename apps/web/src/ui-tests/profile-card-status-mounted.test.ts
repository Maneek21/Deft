import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// A person's card shows their status in words, with or without a picture.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { build } = createRequire(path.join(web, 'package.json'))('esbuild');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');

const STANDINS: Record<string, string> = {
  '@/lib/api': `export const api = { get: async () => ({ ok: true, status: 200, json: async () => window.__person }) };`,
  '@/lib/auth-context': `export const useAuth = () => ({ user: { id: 'me' }, org: {} });`,
  '@/lib/chat-context': `export const useChatContext = () => ({ presence: new Map(), openDmWith: async () => true });`,
  '@/hooks/use-agent-states': 'export const useAgentStates = () => new Map();',
  'next/link': `export default 'a';`,
};

async function cardScript(): Promise<string> {
  const result = await build({
    stdin: {
      resolveDir: web, loader: 'tsx',
      contents: `import { createRoot } from 'react-dom/client'; import { UserProfileCard } from '@/components/user-profile-card';
        createRoot(document.getElementById('root')).render(<UserProfileCard userId="kai" anchorRect={{ top: 0, left: 0, bottom: 0 }} onClose={() => {}} />);`,
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' }, alias: { '@': path.join(web, 'src') },
    plugins: [{
      name: 'stand-ins',
      setup(bundler: any) {
        bundler.onResolve({ filter: /.*/ }, (at: any) => (at.path in STANDINS ? { path: at.path, namespace: 'stand-in' } : undefined));
        bundler.onLoad({ filter: /.*/, namespace: 'stand-in' }, (at: any) => ({ contents: STANDINS[at.path], loader: 'js' }));
      },
    }],
  });
  return result.outputFiles[0].text;
}

test('a status shows on the card with a picture, without one, and not at all when there is none', async (t) => {
  const code = await cardScript();
  for (const [status_emoji, status_text, shown] of [['🍜', 'Lunch', '🍜Lunch'], [null, 'Back at three', 'Back at three'], [null, null, null]] as const) {
    const window = new Window({ url: 'http://localhost/', settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    t.after(() => window.happyDOM.close());
    window.console.timeStamp = () => {};
    window.document.body.innerHTML = '<div id="root"></div>';
    window.__person = { id: 'kai', name: 'Kai Moreno', kind: 'human', role: 'member', status_emoji, status_text };
    window.eval(code);
    for (const start = Date.now(); !window.document.body.textContent.includes('Kai Moreno');) {
      assert.ok(Date.now() - start < 8000, 'the card');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const text = window.document.body.textContent;
    assert.equal(text, `KKai Morenomember${shown ?? ''}OfflineMessage`);
    // A long one keeps to three lines, with the picture at the first.
    const words = [...window.document.querySelectorAll('span')].find((el: any) => status_text && el.textContent === status_text) as any;
    if (status_text) assert.ok(words.className.includes('line-clamp-3') && words.parentElement.className.includes('items-start'));
  }
});
