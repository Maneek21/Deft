// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFileSync } from 'node:fs';

// 164 S2, the web shell speed fixes, each mounted in Chromium with the real
// components. Only the Next.js runtime pieces are stubbed; the navigation stub
// follows window.history the way Next.js does ("Native History API": pushState
// and replaceState sync with useSearchParams and usePathname), and records
// every router call, so a test can tell a router navigation from a history
// update. The API is answered by page.route.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NAVIGATION_STUB = `import { useMemo, useSyncExternalStore } from 'react';
const listeners = new Set();
const notify = () => { for (const listener of listeners) listener(); };
for (const name of ['pushState', 'replaceState']) {
  const original = window.history[name].bind(window.history);
  window.history[name] = (...args) => { original(...args); notify(); };
}
window.addEventListener('popstate', notify);
const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
window.__routerCalls = [];
const router = {
  push(href) { window.__routerCalls.push(['push', String(href)]); window.history.pushState(null, '', href); },
  replace(href) { window.__routerCalls.push(['replace', String(href)]); window.history.replaceState(null, '', href); },
  refresh() {}, back() {}, forward() {}, prefetch() {},
};
const params = {};
export const useRouter = () => router;
export const useParams = () => params;
export const usePathname = () => useSyncExternalStore(subscribe, () => window.location.pathname);
export function useSearchParams() {
  const search = useSyncExternalStore(subscribe, () => window.location.search);
  return useMemo(() => new URLSearchParams(search), [search]);
}
export const redirect = () => {};
export const notFound = () => {};`;

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': NAVIGATION_STUB,
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, scroll, replace, ...rest }) { return createElement('a', { href: typeof href === 'string' ? href : String(href?.pathname ?? ''), ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, fill, ...rest }) { return createElement('img', rest); }",
  'next/dynamic': "export default function dynamic() { return function Dynamic() { return null; }; }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

async function bundle(contents: string) {
  const result = await build({
    stdin: { contents, resolveDir: web, loader: 'tsx' },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    define: {
      'process.env.NODE_ENV': '"test"',
      'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"',
      'process.env.NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL': '"true"',
    },
    logLevel: 'silent',
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image|dynamic)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  return result.outputFiles[0].text as string;
}

type Api = (url: URL, request: any) => unknown | undefined;

async function mount(pathname: string, script: string, answer: Api, options: { role?: string; viewport?: { width: number; height: number }; userAgent?: string } = {}) {
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const tab = await browser.newPage({ reducedMotion: 'reduce', ...(options.viewport ? { viewport: options.viewport } : {}), ...(options.userAgent ? { userAgent: options.userAgent } : {}) });
  tab.setDefaultTimeout(8000);
  // tsx keeps function names in page.evaluate callbacks with an __name helper.
  await tab.addInitScript('window.__name = (fn) => fn;');
  const requests: string[] = [];
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== 'http://127.0.0.1') return route.abort();
    if (url.pathname === pathname && request.resourceType() === 'document') {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head></head><body><div id="root"></div></body></html>' });
    }
    requests.push(`${request.method()} ${url.pathname}${url.search}`);
    if (url.pathname === '/api/auth/me') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'Asia/Kolkata', role: options.role ?? 'member' },
        org: { id: 'org', name: 'Org', slug: 'org' },
      }) });
    }
    const body = answer(url, request);
    if (body === undefined) return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not in this test","code":"NOT_FOUND"}' });
    if (body && typeof body === 'object' && 'delayMs' in (body as Record<string, unknown>)) {
      const { delayMs, json } = body as { delayMs: number; json: unknown };
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(json) }).catch(() => {});
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await tab.goto(`http://127.0.0.1${pathname}`);
  await tab.evaluate((access: string) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
  }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
  await tab.addScriptTag({ content: script });
  return { tab, requests, errors, close: () => browser.close() };
}

// ---------------------------------------------------------------- SPEED-002

/** The app's providers around a button that shows the theme on screen and switches it. */
function themeProbe() {
  const providers = path.join(web, 'src/app/providers.tsx');
  const theme = path.join(web, 'src/components/theme-provider.tsx');
  return bundle(`import { createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { Providers } from ${JSON.stringify(providers)};
import { useTheme } from ${JSON.stringify(theme)};
window.__mounts = 0;
window.__themes = [];
function Probe() {
  const { theme, toggleTheme } = useTheme();
  window.__themes.push(theme);
  useEffect(() => { window.__mounts += 1; }, []);
  return createElement('button', { type: 'button', onClick: toggleTheme, 'data-theme-probe': theme }, 'theme ' + theme);
}
createRoot(document.getElementById('root')).render(createElement(Providers, null, createElement(Probe)));`);
}

test('SPEED-002: the app providers mount their children once, so a cold load asks /api/auth/me once', async () => {
  const script = await themeProbe();
  const f = await mount('/dashboard', script, () => undefined);
  try {
    await f.tab.evaluate(() => localStorage.setItem('deft-theme', 'dark'));
    await f.tab.reload();
    await f.tab.evaluate((access: string) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', access);
    }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
    f.requests.length = 0;
    await f.tab.addScriptTag({ content: script });
    await f.tab.locator('[data-theme-probe="dark"]').waitFor();
    await f.tab.waitForFunction(() => document.documentElement.classList.contains('dark'));
    // Let any second auth read land before counting.
    await f.tab.waitForTimeout(400);
    assert.equal(await f.tab.evaluate(() => (window as any).__mounts), 1, 'the subtree under the providers mounts once');
    assert.deepEqual(f.requests.filter((r) => r === 'GET /api/auth/me'), ['GET /api/auth/me']);
    const themes: string[] = await f.tab.evaluate(() => (window as any).__themes);
    // The theme on the first paint: the context reads the stored theme from its first render, with no default
    // that flips after mount (this page has no first-paint script, so the provider reads the stored choice).
    assert.deepEqual([...new Set(themes)], ['dark'], 'every render read the stored theme');

    await f.tab.locator('[data-theme-probe]').click();
    await f.tab.locator('[data-theme-probe="light"]').waitFor();
    assert.equal(await f.tab.evaluate(() => document.documentElement.classList.contains('light')), true);
    assert.equal(await f.tab.evaluate(() => localStorage.getItem('deft-theme')), 'light');
    assert.equal(await f.tab.evaluate(() => (window as any).__mounts), 1);
    assert.deepEqual(f.errors, []);
  } finally {
    await f.close();
  }
});

test('match system: the page follows the device without a reload, and the switch leaves match system', async () => {
  const f = await mount('/dashboard', await themeProbe(), () => undefined);
  const classes = () => f.tab.evaluate(() => document.documentElement.className);
  try {
    await f.tab.locator('[data-theme-probe="light"]').waitFor();
    await f.tab.emulateMedia({ colorScheme: 'dark' });
    await f.tab.locator('[data-theme-probe="dark"]').waitFor();
    assert.equal(await classes(), 'dark');
    assert.equal(await f.tab.evaluate(() => localStorage.getItem('deft-theme')), null, 'following the device stores nothing');

    await f.tab.locator('[data-theme-probe]').click();
    await f.tab.locator('[data-theme-probe="light"]').waitFor();
    assert.equal(await f.tab.evaluate(() => localStorage.getItem('deft-theme')), 'light');
    await f.tab.emulateMedia({ colorScheme: 'light' });
    await f.tab.emulateMedia({ colorScheme: 'dark' });
    await f.tab.waitForTimeout(200);
    assert.equal(await classes(), 'light', 'a chosen mode stays put');
    assert.deepEqual(f.errors, []);
  } finally {
    await f.close();
  }
});

// ------------------------------------------------------------ banner slot

const IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

// The dashboard as the (app) layout renders it: the page, then the shell's
// bottom notice column holding the install hint (components/bottom-notices.tsx).
async function mountBanner(aiConfig: unknown, role: string, viewport: { width: number; height: number }, userAgent?: string) {
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const banner = path.join(web, 'src/components/ai-provider-banner.tsx');
  const notices = path.join(web, 'src/components/bottom-notices.tsx');
  const hint = path.join(web, 'src/components/ios-install-hint.tsx');
  const script = await bundle(`import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${JSON.stringify(auth)};
import { AIProviderBanner } from ${JSON.stringify(banner)};
import { BottomNotices } from ${JSON.stringify(notices)};
import { IosInstallHint } from ${JSON.stringify(hint)};
function Page() {
  return createElement('div', null,
    createElement('div', { style: { width: '100%', maxWidth: 1320, margin: '0 auto', padding: '0 24px 64px' } },
      createElement(AIProviderBanner),
      createElement('section', { id: 'hero', style: { height: 120 } }, 'Hero'),
      createElement('section', { id: 'grid', style: { height: 600 } }, 'Grid')),
    createElement(BottomNotices, null, createElement(IosInstallHint)));
}
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Page)));`);
  return mount('/dashboard', script, (url) => {
    if (url.pathname === '/api/org/ai-config') return { delayMs: 300, json: aiConfig };
    return undefined;
  }, { role, viewport, userAgent });
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`dashboard AI banner (${viewport.width}px): appearing late never moves the page below it`, async () => {
    const f = await mountBanner({ has_provider: false }, 'owner', viewport);
    try {
      await f.tab.locator('#hero').waitFor();
      const before = await f.tab.evaluate(() => [document.getElementById('hero')!.getBoundingClientRect().top, document.getElementById('grid')!.getBoundingClientRect().top]);
      await f.tab.getByText('AI features are off').waitFor();
      const after = await f.tab.evaluate(() => [document.getElementById('hero')!.getBoundingClientRect().top, document.getElementById('grid')!.getBoundingClientRect().top]);
      assert.deepEqual(after, before, 'Hero and the grid stay where they were');
      const box = await f.tab.getByText('AI features are off').evaluate((el: Element) => {
        let node: Element | null = el;
        while (node && getComputedStyle(node).position !== 'fixed') node = node.parentElement;
        // The notice itself: the slot around it is larger, with room for its shadow past the screen's edge.
        const rect = node && el.closest('[role="status"]')?.getBoundingClientRect();
        return node && rect ? { bottom: rect.bottom, right: rect.right, left: rect.left } : null;
      });
      assert.ok(box, 'the banner sits in a fixed slot');
      assert.ok(box.bottom <= viewport.height && box.left >= 0 && box.right <= viewport.width, `inside the viewport: ${JSON.stringify(box)}`);
      // Same text, link and dismiss as before.
      assert.match(await f.tab.evaluate(() => document.body.innerText), /Add a provider key to unlock Defty, summaries, classification, and more\./);
      assert.equal(await f.tab.getByRole('link', { name: 'Configure' }).getAttribute('href'), '/settings/ai');
      await f.tab.getByRole('button', { name: 'Dismiss' }).click();
      await f.tab.getByText('AI features are off').waitFor({ state: 'detached' });
      assert.equal(await f.tab.evaluate(() => sessionStorage.getItem('deft-ai-banner-dismissed')), '1');
      assert.deepEqual(f.errors, []);
    } finally {
      await f.close();
    }
  });
}

test('dashboard AI banner on iPhone Safari: it stacks with the install hint instead of under it, and both stay usable', async () => {
  const viewport = { width: 390, height: 844 };
  const f = await mountBanner({ has_provider: false }, 'owner', viewport, IPHONE_SAFARI);
  try {
    await f.tab.getByText('Add Deft to your Home Screen').waitFor();
    const hintBox = () => f.tab.getByText('Add Deft to your Home Screen').evaluate((el: Element) => {
      const r = el.closest('[role="status"]')!.getBoundingClientRect();
      return [r.top, r.bottom, r.left, r.right];
    });
    const before = await f.tab.evaluate(() => document.getElementById('grid')!.getBoundingClientRect().top);
    const hintBefore = await hintBox();
    assert.equal(await f.tab.getByText('AI features are off').count(), 0, 'the AI notice arrives after the hint');
    await f.tab.getByText('AI features are off').waitFor();
    assert.equal(await f.tab.evaluate(() => document.getElementById('grid')!.getBoundingClientRect().top), before);
    assert.deepEqual(await hintBox(), hintBefore, 'the install hint already on screen does not move when the notice arrives');
    const boxes = await f.tab.evaluate(() => {
      const box = (text: string) => {
        let node = Array.from(document.querySelectorAll('[role="status"]')).find((el) => el.textContent?.includes(text))!;
        const r = node.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      };
      return { hint: box('Add Deft to your Home Screen'), banner: box('AI features are off') };
    });
    const overlap = boxes.hint.top < boxes.banner.bottom && boxes.banner.top < boxes.hint.bottom;
    assert.equal(overlap, false, JSON.stringify(boxes));
    for (const b of [boxes.hint, boxes.banner]) assert.ok(b.top >= 0 && b.bottom <= viewport.height, JSON.stringify(boxes));
    // What is on top at the Configure link is the link itself.
    const configure = f.tab.getByRole('link', { name: 'Configure' });
    const hit = await configure.evaluate((el: Element) => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    });
    assert.equal(hit, true);
    await f.tab.locator('[role="status"]', { hasText: 'AI features are off' }).getByRole('button', { name: 'Dismiss' }).click();
    await f.tab.getByText('AI features are off').waitFor({ state: 'detached' });
    await f.tab.getByText('Add Deft to your Home Screen').waitFor();
    assert.deepEqual(f.errors, []);
  } finally {
    await f.close();
  }
});

test('dashboard AI banner: the reasoning-model notice keeps its text; a member never asks for the AI config', async () => {
  const owner = await mountBanner({ has_provider: true, has_reason_provider: false, reason_provider: { reason: 'Pick a reasoning model.' } }, 'admin', { width: 1440, height: 900 });
  try {
    await owner.tab.getByText('Defty needs a reasoning model').waitFor();
    await owner.tab.getByText('Pick a reasoning model.').waitFor();
  } finally {
    await owner.close();
  }
  const member = await mountBanner({ has_provider: false }, 'member', { width: 1440, height: 900 });
  try {
    await member.tab.locator('#hero').waitFor();
    await member.tab.waitForTimeout(500);
    assert.equal(member.requests.some((r) => r.includes('/api/org/ai-config')), false);
    assert.equal(await member.tab.getByText('AI features are off').count(), 0);
  } finally {
    await member.close();
  }
});

// ---------------------------------------------------------------- SPEED-003

const PROJECTS = [
  { id: 'p1', name: 'Alpha', prefix: 'ALP', color: '#888888', icon: null, lead_id: null, visibility: 'workspace', is_archived: false, task_count: 1, open_task_count: 1 },
  { id: 'p2', name: 'Beta', prefix: 'BET', color: '#888888', icon: null, lead_id: null, visibility: 'workspace', is_archived: false, task_count: 1, open_task_count: 1 },
];
function taskFor(projectId: string, n: number, title: string) {
  return {
    id: `${projectId}-t${n}`, project_id: projectId, number: n, identifier: `${projectId.toUpperCase()}-${n}`, title, description: null,
    status: 'todo', priority: 'p2', assignee_id: null, assignee_ids: [], reporter_id: 'viewer', due_date: null, start_date: null,
    labels: [], position: 1, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', parent_id: null, subtask_count: 0,
  };
}

async function mountTasks(search: string) {
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const page = path.join(web, 'src/app/(app)/tasks/page.tsx');
  const script = await bundle(`import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${JSON.stringify(auth)};
import TasksPage from ${JSON.stringify(page)};
window.history.replaceState(null, '', ${JSON.stringify(`/tasks${search}`)});
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(TasksPage)));`);
  return mount('/tasks', script, (url) => {
    if (url.pathname === '/api/projects') return PROJECTS;
    if (url.pathname === '/api/projects/p1/tasks') return [taskFor('p1', 1, 'Alpha task one')];
    if (url.pathname === '/api/projects/p2/tasks') return [taskFor('p2', 1, 'Beta task one')];
    if (url.pathname === '/api/members') return [];
    if (url.pathname === '/api/labels' || url.pathname.endsWith('/labels')) return [];
    if (url.pathname.endsWith('/resolved-config')) return null;
    return undefined;
  }, { viewport: { width: 1440, height: 900 } });
}

test('SPEED-003: bare /tasks names its default project in the address without a router navigation, and still loads its tasks', async () => {
  const f = await mountTasks('');
  try {
    await f.tab.getByText('Alpha task one').waitFor();
    assert.equal(await f.tab.evaluate(() => window.location.pathname + window.location.search), '/tasks?project=p1');
    const calls: Array<[string, string]> = await f.tab.evaluate(() => (window as any).__routerCalls);
    assert.deepEqual(calls, [], 'the initial default-project sync is a history update, not router.replace');
    assert.equal(f.requests.filter((r) => r.split('?')[0] === 'GET /api/projects/p1/tasks').length >= 1, true);
    assert.equal(f.requests.filter((r) => r === 'GET /api/auth/me').length, 1);
    assert.deepEqual(f.errors, []);
  } finally {
    await f.close();
  }
});

test('SPEED-003: choosing another project still navigates with the router and loads that project', async () => {
  const f = await mountTasks('');
  try {
    await f.tab.getByText('Alpha task one').waitFor();
    // The project picker opens from the current project's name.
    await f.tab.getByRole('button', { name: /Alpha/ }).first().click();
    await f.tab.getByRole('button', { name: /Beta/ }).first().click();
    await f.tab.getByText('Beta task one').waitFor();
    const calls: Array<[string, string]> = await f.tab.evaluate(() => (window as any).__routerCalls);
    assert.equal(calls.length, 1, JSON.stringify(calls));
    assert.equal(calls[0][0], 'push');
    assert.match(calls[0][1], /^\/tasks\?(.*&)?project=p2(&|$)/);
    assert.equal(await f.tab.evaluate(() => new URLSearchParams(window.location.search).get('project')), 'p2');
    assert.deepEqual(f.errors, []);
  } finally {
    await f.close();
  }
});

test('SPEED-003: an address that already names its project makes no history or router update', async () => {
  const f = await mountTasks('?project=p2');
  try {
    await f.tab.getByText('Beta task one').waitFor();
    assert.deepEqual(await f.tab.evaluate(() => (window as any).__routerCalls), []);
    assert.equal(await f.tab.evaluate(() => window.location.search), '?project=p2');
    assert.equal(f.requests.some((r) => r.split('?')[0] === 'GET /api/projects/p1/tasks'), false);
  } finally {
    await f.close();
  }
});

// ---------------------------------------------------------------- SPEED-007

async function gatePage() {
  const gate = path.join(web, 'src/lib/onboarding-gate.ts');
  const script = await bundle(`import { OnboardingGate } from ${JSON.stringify(gate)};
window.OnboardingGate = OnboardingGate;
document.getElementById('root').textContent = 'ready';`);
  return mount('/gate', script, () => undefined);
}

test('SPEED-007: a completed onboarding is asked once per account, and never again until the account changes', async () => {
  const f = await gatePage();
  try {
    await f.tab.getByText('ready').waitFor();
    const result = await f.tab.evaluate(async () => {
      const gate = new (window as any).OnboardingGate();
      let calls = 0;
      const reply = (completed: unknown) => async () => { calls += 1; return new Response(JSON.stringify({ completed }), { status: 200 }); };
      const out: unknown[] = [];
      out.push(await gate.needsWelcome('u1:o1', reply(true)));
      out.push(await gate.needsWelcome('u1:o1', reply(false)));
      out.push(calls);
      // Another account (or the same person in another workspace) asks again.
      out.push(await gate.needsWelcome('u1:o2', reply(false)));
      out.push(calls);
      out.push(await gate.needsWelcome('u2:o1', reply(true)));
      // Back to the first account: what was learned about it was dropped on the switch.
      out.push(await gate.needsWelcome('u1:o1', reply(false)));
      out.push(calls);
      return out;
    });
    assert.deepEqual(result, [false, false, 1, true, 2, false, true, 4]);
  } finally {
    await f.close();
  }
});

test('SPEED-007: only completed === true is remembered; failures and incomplete answers ask again', async () => {
  const f = await gatePage();
  try {
    await f.tab.getByText('ready').waitFor();
    const result = await f.tab.evaluate(async () => {
      const gate = new (window as any).OnboardingGate();
      let calls = 0;
      const out: unknown[] = [];
      const ask = (fetchState: () => Promise<Response>) => gate.needsWelcome('u1:o1', async () => { calls += 1; return fetchState(); });
      out.push(await ask(async () => new Response('{}', { status: 500 })));
      out.push(await ask(async () => { throw new Error('offline'); }));
      out.push(await ask(async () => new Response(JSON.stringify({ completed: 'yes' }), { status: 200 })));
      out.push(await ask(async () => new Response(JSON.stringify({ completed: false }), { status: 200 })));
      out.push(await ask(async () => new Response(JSON.stringify({ completed: false }), { status: 200 })));
      out.push(calls);
      return out;
    });
    assert.deepEqual(result, [false, false, false, true, true, 5]);
  } finally {
    await f.close();
  }
});

test('SPEED-007: an answer about an account that has since been switched away is ignored', async () => {
  const f = await gatePage();
  try {
    await f.tab.getByText('ready').waitFor();
    const result = await f.tab.evaluate(async () => {
      const gate = new (window as any).OnboardingGate();
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const first = gate.needsWelcome('u1:o1', async () => { await held; return new Response(JSON.stringify({ completed: false }), { status: 200 }); });
      gate.setAccount('u2:o1');
      release();
      const staleIncomplete = await first;
      const late = gate.needsWelcome('u2:o1', async () => { await new Promise((r) => setTimeout(r, 20)); return new Response(JSON.stringify({ completed: true }), { status: 200 }); });
      gate.setAccount(null);
      const staleComplete = await late;
      // The late "completed" for u2 must not have been remembered after sign-out.
      let asked = false;
      await gate.needsWelcome('u2:o1', async () => { asked = true; return new Response(JSON.stringify({ completed: true }), { status: 200 }); });
      // A -> B -> A while an old question about A is still out: a fresh
      // "completed" for A is kept, and the old "incomplete" is ignored.
      let releaseOld!: () => void;
      const heldOld = new Promise<void>((resolve) => { releaseOld = resolve; });
      const old = gate.needsWelcome('u3:o1', async () => { await heldOld; return new Response(JSON.stringify({ completed: false }), { status: 200 }); });
      gate.setAccount('u4:o1');
      gate.setAccount('u3:o1');
      const fresh = await gate.needsWelcome('u3:o1', async () => new Response(JSON.stringify({ completed: true }), { status: 200 }));
      releaseOld();
      const switchedBack = await old;
      let askedAgain = false;
      const after = await gate.needsWelcome('u3:o1', async () => { askedAgain = true; return new Response(JSON.stringify({ completed: false }), { status: 200 }); });
      return [staleIncomplete, staleComplete, asked, fresh, switchedBack, after, askedAgain];
    });
    assert.deepEqual(result, [false, false, true, false, false, false, false]);
  } finally {
    await f.close();
  }
});

test('SPEED-007: the app layout asks the onboarding gate, keyed on the session user and workspace', async () => {
  const layout = readFileSync(path.join(web, 'src/app/(app)/layout.tsx'), 'utf8');
  assert.match(layout, /from '@\/lib\/onboarding-gate'/);
  assert.match(layout, /needsWelcome\(/);
  assert.match(layout, /\$\{user\.id\}:\$\{org\??\.id/);
  assert.doesNotMatch(layout, /api\.get\('\/api\/auth\/onboarding'\)\.then/);
});
