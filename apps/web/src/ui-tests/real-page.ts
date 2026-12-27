// A real page of the app in Chromium, inside the real sign-in provider, with the API answered by the test.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT: Record<string, string> = {
  'next/navigation': "const params = new URLSearchParams(window.location.search); const router = { push(to) { (window.__went ||= []).push(to); }, replace(to) { (window.__went ||= []).push(to); }, refresh() {}, back() {}, prefetch() {} }; export const usePathname = () => window.location.pathname; export const useParams = () => window.__params ?? {}; export const useSearchParams = () => params; export const useRouter = () => router;",
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

/** `imports` brings names into scope and `element` is JSX that uses them. */
export async function pageScript(imports: string, element: string): Promise<string> {
  const out = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';\nimport { AuthProvider } from '@/lib/auth-context';\n${imports}\ncreateRoot(document.getElementById('root')).render(<AuthProvider>${element}</AuthProvider>);`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  return out.outputFiles[0].text;
}

export const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

export type Sent = { method: string; path: string; query: Record<string, string>; body: any };
export type Reply = { status?: number; body: unknown } | null;

/**
 * Opens `at` signed in as Ada. `answer` gives the API's replies; null is an empty 404, except for who is signed in.
 * `refused`: the browser refuses storage, so nobody is signed in.
 */
export async function openPage(browser: any, script: string, at: string, answer: (sent: Sent) => Reply | Promise<Reply>, params: Record<string, string> = {}, { refused = false } = {}) {
  const tab = await browser.newPage();
  tab.setDefaultTimeout(6000);
  const sent: Sent[] = [];
  let loads = 0;
  const token = `h.${Buffer.from(JSON.stringify({ id: 'ada', org_id: 'org', sid: 's' })).toString('base64url')}.s`;
  await tab.addInitScript(({ token, params, refused }: { token: string; params: Record<string, string>; refused: boolean }) => {
    (window as any).__params = params;
    for (const name of refused ? ['localStorage', 'sessionStorage'] : []) {
      Object.defineProperty(window, name, { configurable: true, get() { throw new DOMException('Access is denied for this document.', 'SecurityError'); } });
    }
    if (refused) return;
    localStorage.setItem('deft-access-token', token);
    localStorage.setItem('deft-refresh-token', token);
  }, { token, params, refused });
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== ORIGIN) return route.abort();
    if (request.resourceType() === 'document') {
      loads += 1;
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Deft</title><div id="root"></div>' });
    }
    const one: Sent = { method: request.method(), path: url.pathname, query: Object.fromEntries(url.searchParams), body: request.postData() ? JSON.parse(request.postData()) : null };
    sent.push(one);
    const reply = await answer(one) ?? (url.pathname === '/api/auth/me'
      ? { body: { user: { id: 'ada', name: 'Ada', email: 'ada@example.test', timezone: 'Europe/Paris', role: 'member' }, org: { id: 'org', name: 'Org', slug: 'org' } } }
      : { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } });
    return route.fulfill({ status: reply.status ?? 200, contentType: 'application/json', body: JSON.stringify(reply.body) }).catch(() => {});
  });
  await tab.goto(`${ORIGIN}${at}`);
  await tab.addScriptTag({ content: script });
  return { tab, sent, loads: () => loads };
}
