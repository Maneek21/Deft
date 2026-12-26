import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The real AI setup page and AI settings page inside the real AuthProvider,
// mounted in Chromium, with the API answered by page.route: what a person sees
// when their provider does not accept the key, cannot be asked about it yet,
// or refuses a saved key later.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'const go = (to) => { window.__went = to; }; const router = { push: go, replace: go, refresh() {}, back() {}, prefetch() {} }; export const usePathname = () => window.location.pathname; export const useRouter = () => router; export const useSearchParams = () => new URLSearchParams();',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};
const PAGES = { '/setup-ai': 'src/app/setup-ai/page.tsx', '/settings/ai': 'src/app/(app)/settings/ai/page.tsx' };
const REFUSED = 'OpenAI did not accept this key. Check it and try again.';
const UNCHECKED = 'Your OpenAI key is saved, but it could not be checked yet. If Defty does not answer, check the key in Settings, AI.';
const KEY = 'sk-made-up-0000';

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}
function config(openai: boolean, refused: string[] = []) {
  const none = { configured: false, mask: null };
  return {
    api_keys: { anthropic: none, openai: openai ? { configured: true, mask: '…0000' } : none, openrouter: none, ollama: none },
    ai_models: {}, ollama_url: null, env_fallback: { anthropic: false, openai: false, openrouter: false, ollama: false },
    refused_keys: refused, can_manage: true, has_provider: openai, has_reason_provider: openai,
    reason_provider: { ready: openai, provider: 'openai', model: 'made-up-model' },
    embed: { provider: 'off', base_url: '', model: '', has_key: false }, transcription: { provider: 'local', effective: 'none' }, hosted: true,
  };
}

type Api = { get: () => unknown; put: (body: any) => { status: number; body: unknown } };

async function mounted(at: keyof typeof PAGES, api: Api, act: (tab: any) => Promise<void>) {
  const bundle = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import Page from ${JSON.stringify(path.join(web, PAGES[at]))};
import { AuthProvider } from ${JSON.stringify(path.join(web, 'src/lib/auth-context.tsx'))};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Page)));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const tab = await browser.newPage();
    tab.setDefaultTimeout(6000);
    await tab.route('**/*', (route: any) => {
      const request = route.request();
      const url = new URL(request.url());
      const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== 'http://127.0.0.1') return route.abort();
      if (url.pathname === at) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      if (url.pathname === '/api/auth/me') {
        return json({ user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: 'owner' }, org: { id: 'org', name: 'Org', slug: 'org' } });
      }
      if (url.pathname === '/api/org/ai-config') {
        if (request.method() === 'GET') return json(api.get());
        const answer = api.put(JSON.parse(request.postData() ?? '{}'));
        return json(answer.body, answer.status);
      }
      return route.abort();
    });
    await tab.goto(`http://127.0.0.1${at}`);
    await tab.evaluate((access: string) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', access);
    }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
    await tab.addScriptTag({ content: bundle.outputFiles[0].text });
    await act(tab);
  } finally {
    await browser.close();
  }
}
const went = (tab: any) => tab.evaluate(() => (window as any).__went ?? null);

test('AI settings show the chat sorting model and explain a temporary substitution', async () => {
  for (const fallback of [false, true]) {
    const model = fallback ? 'main-model' : 'sorting-model';
    await mounted('/settings/ai', {
      get: () => ({ ...config(true), chat_sorting: { model, fallback } }),
      put: () => { throw new Error('read only'); },
    }, async (tab) => {
      await tab.getByRole('tab', { name: 'Model routing' }).click();
      const text = await tab.locator('body').innerText();
      assert.ok(text.includes(`Chat messages are sorted by ${model}.`));
      assert.equal(text.includes('The OpenAI key in use cannot use the usual sorting model. Deft will try it again within an hour.'), fallback);
      assert.ok(!text.includes('Key refused'));
    });
  }
});

test('AI setup: a key the provider does not accept keeps the person on the page with the reason', async () => {
  await mounted('/setup-ai', { get: () => config(false), put: () => ({ status: 400, body: { error: REFUSED, code: 'AI_KEY_REFUSED' } }) }, async (tab) => {
    await tab.getByRole('button', { name: 'OpenAI', exact: true }).click();
    await tab.getByPlaceholder('sk-...', { exact: true }).fill(KEY);
    await tab.getByRole('button', { name: /Save and continue/ }).click();
    assert.equal(await tab.getByRole('alert').innerText(), REFUSED);
    assert.equal(await went(tab), null);
    assert.equal(await tab.getByPlaceholder('sk-...', { exact: true }).inputValue(), KEY, 'the key stays in the box to correct');
  });
});

test('AI setup: a key that could not be checked is saved, says so, and then continues', async () => {
  await mounted('/setup-ai', { get: () => config(false), put: () => ({ status: 200, body: { ...config(true), key_notice: UNCHECKED } }) }, async (tab) => {
    await tab.getByRole('button', { name: 'OpenAI', exact: true }).click();
    await tab.getByPlaceholder('sk-...', { exact: true }).fill(KEY);
    await tab.getByRole('button', { name: /Save and continue/ }).click();
    await tab.getByRole('heading', { name: 'Key saved' }).waitFor();
    assert.equal(await tab.getByRole('status').innerText(), UNCHECKED);
    assert.equal(await went(tab), null);
    await tab.getByRole('button', { name: /Continue/ }).click();
    assert.equal(await went(tab), '/dashboard');
  });
});

test('AI setup: an accepted key continues at once', async () => {
  await mounted('/setup-ai', { get: () => config(false), put: () => ({ status: 200, body: { ...config(true), key_notice: null } }) }, async (tab) => {
    await tab.getByRole('button', { name: 'OpenAI', exact: true }).click();
    await tab.getByPlaceholder('sk-...', { exact: true }).fill(KEY);
    await tab.getByRole('button', { name: /Save and continue/ }).click();
    await tab.waitForFunction(() => (window as any).__went === '/dashboard');
  });
});

test('AI settings: a saved key its provider refused says "Key refused" until it is replaced', async () => {
  let refused = ['openai'];
  let answer: { status: number; body: unknown } = { status: 400, body: { error: REFUSED, code: 'AI_KEY_REFUSED' } };
  await mounted('/settings/ai', { get: () => config(true, refused), put: () => answer }, async (tab) => {
    await tab.getByText('Key refused', { exact: true }).waitFor();
    assert.equal(await tab.getByText('Configured', { exact: true }).count(), 0);
    await tab.getByText('OpenAI refused this key the last time Defty used it.', { exact: false }).waitFor();

    await tab.getByRole('button', { name: 'Replace', exact: true }).click();
    await tab.getByPlaceholder('sk-…', { exact: true }).fill(KEY);
    await tab.getByRole('button', { name: 'Save', exact: true }).click();
    await tab.getByRole('alert').filter({ hasText: REFUSED }).waitFor();

    refused = [];
    answer = { status: 200, body: { ...config(true), key_notice: UNCHECKED } };
    await tab.getByRole('button', { name: 'Save', exact: true }).click();
    await tab.getByRole('status').filter({ hasText: UNCHECKED }).waitFor();
    await tab.getByText('Configured', { exact: true }).waitFor();
    assert.equal(await tab.getByText('Key refused', { exact: true }).count(), 0);
  });
});
