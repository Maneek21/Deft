import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { leftOutLabel } from '../lib/document-outside-links';

// Links to a copy of a doc, mounted in Chromium with the API mocked: the page
// someone with a link sees, and the Share window's section for people outside
// with the preview, the update and Turn off.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const TOKEN = 'T'.repeat(43);
const OTHER = 'U'.repeat(43);
const DOC = 'doc1';
const LINKS = `/api/documents/${DOC}/outside-links`;
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const session = `h.${Buffer.from(JSON.stringify({ id: 'me', org_id: 'org', sid: 's', jti: 'j' })).toString('base64url')}.s`;

const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const t = (text: string, ...marks: unknown[]) => ({ type: 'text', text, ...(marks.length ? { marks } : {}) });
const cell = (type: string, text: string) => ({ type, content: [p(t(text))] });
const CONTENT = { type: 'doc', content: [
  { type: 'tableOfContents' },
  { type: 'heading', attrs: { level: 1 }, content: [t('Dates')] },
  p(t('bold', { type: 'bold' }), t('italic', { type: 'italic' }), t('gone', { type: 'strike' }), t('line', { type: 'underline' }), t('code', { type: 'code' }), t('light', { type: 'highlight' }), { type: 'hardBreak' }, { type: 'leftOut' }),
  p(t('city page', { type: 'link', href: 'https://example.org/rivas' }), t('bad', { type: 'link', href: 'javascript:window.pwned=1' })),
  { type: 'bulletList', content: [{ type: 'listItem', content: [p(t('point'))] }] },
  { type: 'orderedList', attrs: { start: 3 }, content: [{ type: 'listItem', content: [p(t('third'))] }] },
  { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [p(t('sent'))] }, { type: 'taskItem', content: [p(t('open'))] }] },
  { type: 'blockquote', content: [p(t('quoted'))] },
  { type: 'codeBlock', content: [t('</code><script>window.pwned=1</script>')] },
  { type: 'horizontalRule' },
  { type: 'image', attrs: { image: 0, width: 40, height: 20, alt: 'Site plan' } },
  { type: 'table', content: [{ type: 'tableRow', content: [cell('tableHeader', 'Dock'), cell('tableHeader', 'Opens')] }, { type: 'tableRow', content: [cell('tableCell', 'Reception'), cell('tableCell', '06:00')] }] },
  { type: 'callout', attrs: { emoji: '⚠️' }, content: [p(t('careful'))] },
  { type: 'details', content: [{ type: 'detailsSummary', content: [t('More')] }, { type: 'detailsContent', content: [p(t('inside'))] }] },
  { type: 'leftOut' },
  { type: 'somethingNew', content: [p(t('never shown'))] },
  p(t('W'.repeat(400))),
  { type: 'heading', attrs: { level: 2 }, content: [t('Who to ask')] },
] };
const PAGE = { workspace_name: 'Larkspur Freight', title: 'Moving <img src=x onerror="window.pwned=1">', content: CONTENT };

let bundled: Promise<{ js: string; css: string }> | null = null;
const bundle = () => bundled ??= (async () => {
  const at = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${at('lib/auth-context.tsx')};
import Outside from ${at('app/d-shared/page.tsx')};
import { DocumentShareDialog } from ${at('components/documents/document-share-dialog.tsx')};
const Share = () => createElement(DocumentShareDialog, { documentId: '${DOC}', title: 'Moving the depot', drive: { id: 'd1', name: 'Depot', kind: 'private' }, orgName: 'Org', scope: 'org:me:s:1', selfId: 'me', canShareOutside: !location.search.includes('guest'), onClose: () => {} });
const Page = location.pathname === '/d-shared' ? Outside : Share;
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Page)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') }, loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/(link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({
          contents: `import { createElement } from 'react'; export default function Stub({ priority, prefetch, ...rest }) { return createElement('${args.path === 'next/link' ? 'a' : 'img'}', rest); }`, loader: 'js', resolveDir: web,
        }));
      },
    }],
  });
  return { js: result.outputFiles[0].text as string, css: await appStyles(['src/app', 'src/components/controls', 'src/components/documents', 'src/components/drive', 'src/components/auth-screen.tsx', 'src/lib/editor/document-body-class.ts']) };
})();

type Seen = { method: string; path: string; body: any; headers: Record<string, string> };
type Answer = { status?: number; body?: unknown; bytes?: Buffer; type?: string } | null;

async function openPage(browser: any, address: string, answer: (seen: Seen) => Answer, options: { phone?: boolean; theme?: 'light' | 'dark'; signedIn?: boolean } = {}) {
  const { js, css } = await bundle();
  const context = await browser.newContext({ viewport: options.phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: Boolean(options.phone) });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN });
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  const seen: Seen[] = [];
  const outside: string[] = [];
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== ORIGIN) { outside.push(request.url()); return route.abort(); }
    if (url.pathname === address.split(/[#?]/)[0]) return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: options.theme ?? 'light', css }) });
    if (!url.pathname.startsWith('/api/')) return route.abort();
    if (url.pathname === '/api/auth/me') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: 'me', name: 'Ana Ruiz', email: 'ana@example.test', timezone: 'UTC', role: 'member' }, org: { id: 'org', name: 'Org', slug: 'org' } }) });
    const one = { method: request.method(), path: url.pathname, body: request.postDataJSON?.() ?? null, headers: request.headers() };
    seen.push(one);
    const got = answer(one) ?? { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } };
    return route.fulfill({ status: got.status ?? 200, contentType: got.type ?? 'application/json', body: got.bytes ?? JSON.stringify(got.body) });
  });
  await tab.goto(`${ORIGIN}${address}`);
  if (options.signedIn) await tab.evaluate((value: string) => { localStorage.setItem('deft-access-token', value); localStorage.setItem('deft-refresh-token', value); }, session);
  await tab.addScriptTag({ content: js });
  return { tab, seen, outside };
}

let browser: any;
test.before(async () => { browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

const opened = (r: Seen): Answer => r.path === '/api/file-links/document' ? { body: { ...PAGE, title: r.body.token === OTHER ? 'Another doc' : PAGE.title, expires_at: inDays(7) } }
  : r.path === '/api/file-links/document-image' ? { bytes: PNG, type: 'image/png' } : null;

test('someone with a link reads the copy: every block, no script, nothing asked of anyone else, the token only in bodies', async () => {
  for (const options of [{}, { theme: 'dark' as const }, { phone: true }]) {
    const { tab, seen, outside } = await openPage(browser, `/d-shared#${TOKEN}`, opened, options);
    await tab.locator('article img').waitFor();
    const page = await tab.evaluate(() => {
      return {
        title: document.querySelector('article h1')!.textContent, text: document.querySelector('article')!.textContent!,
        tags: Object.fromEntries(['strong', 'em', 's', 'u', 'mark', 'ul', 'ol[start="3"]', 'ul[data-type=taskList] input:checked', 'blockquote', 'pre', 'hr', 'th', 'td', '.deft-callout', 'details', 'nav button', 'p[data-left-out]', 'span[data-left-out]', 'script', 'img'].map((s) => [s, document.querySelectorAll(`article ${s}`).length])),
        links: [...document.querySelectorAll('article a')].map((a) => [a.getAttribute('href'), a.getAttribute('target'), a.getAttribute('rel'), a.getAttribute('referrerpolicy')]),
        image: [(document.querySelector('article img') as HTMLImageElement).src.slice(0, 5), (document.querySelector('article img') as HTMLImageElement).alt],
        pwned: (window as any).pwned, wide: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    assert.equal(page.title, PAGE.title);
    assert.deepEqual(page.tags, { strong: 2, em: 1, s: 1, u: 1, mark: 1, ul: 3, 'ol[start="3"]': 1, 'ul[data-type=taskList] input:checked': 1, blockquote: 1, pre: 1, hr: 1, th: 2, td: 2, '.deft-callout': 1, details: 1, 'nav button': 2, 'p[data-left-out]': 2, 'span[data-left-out]': 1, script: 0, img: 1 });
    assert.deepEqual(page.links, [['https://example.org/rivas', '_blank', 'noopener noreferrer nofollow', 'no-referrer']]);
    assert.deepEqual(page.image, ['blob:', 'Site plan']);
    assert.ok(!page.text.includes('never shown'));
    assert.match(page.text, /A doc from Larkspur Freight/);
    assert.match(page.text, /This is a copy\. The link ends on /);
    assert.equal(page.pwned, undefined);
    assert.ok(page.wide <= 0, 'the page never moves sideways');
    assert.deepEqual(outside, []);
    assert.deepEqual(seen.map((r) => [r.method, r.path, r.body]), [['POST', '/api/file-links/document', { token: TOKEN }], ['POST', '/api/file-links/document-image', { token: TOKEN, image: 0 }]]);
    assert.ok(seen.every((r) => !r.headers.authorization && !r.headers.cookie && !JSON.stringify(r.headers).includes(TOKEN)));
    await tab.context().close();
  }
});

test('Contents goes to a heading by keyboard and leaves the address as it is; another link shows another copy', async () => {
  const { tab } = await openPage(browser, `/d-shared#${TOKEN}`, opened);
  await tab.getByRole('button', { name: 'Who to ask' }).focus();
  await tab.keyboard.press('Enter');
  assert.equal(await tab.evaluate(() => document.activeElement?.textContent), 'Who to ask');
  assert.equal(new URL(tab.url()).hash, `#${TOKEN}`);
  await tab.evaluate((token: string) => { location.hash = token; }, OTHER);
  await tab.getByRole('heading', { name: 'Another doc' }).waitFor();
  await tab.context().close();
});

test('a link that stopped shows the page of a file’s link; a limit can be tried again; a picture that never comes says so', async () => {
  for (const [address, status] of [[`/d-shared#${TOKEN}`, 404], ['/d-shared', 0], [`/d-shared#${TOKEN}`, 400]] as const) {
    const { tab } = await openPage(browser, address, () => ({ status, body: { error: 'x', code: 'LINK_NOT_WORKING' } }));
    await tab.getByRole('heading', { name: 'This link doesn’t work any more' }).waitFor();
    await tab.context().close();
  }
  const paused = await openPage(browser, `/d-shared#${TOKEN}`, () => ({ status: 503, body: { error: 'x', code: 'PAUSED' } }));
  await paused.tab.getByText('This page is paused for now. Try again later.').waitFor();
  await paused.tab.context().close();
  let tries = 0;
  const { tab } = await openPage(browser, `/d-shared#${TOKEN}`, (r) => {
    if (r.path === '/api/file-links/document-image') return { bytes: Buffer.from('<svg/>'), type: 'image/svg+xml' };
    return ++tries === 1 ? { status: 429, body: { error: 'x', code: 'RATE_LIMITED' } } : opened(r);
  });
  await tab.getByText('Too many tries. Wait a minute, then try again.').waitFor();
  await tab.getByRole('button', { name: 'Try again' }).click();
  await tab.getByText('Image not available').waitFor();
  assert.equal(await tab.locator('article img').count(), 0);
  await tab.context().close();
});

const link = (id: string, more: Record<string, unknown> = {}) => ({ id, created_by_name: 'Ana Ruiz', created_at: inDays(-1), expires_at: inDays(6), copied_at: inDays(-1), open_count: 0, last_opened_at: null, works: true, ...more });
const base = (r: Seen): Answer => r.path.endsWith('/shares') ? { body: { shares: [] } } : r.path === '/api/members' ? { body: [] } : r.path === '/api/drives' ? { body: { drives: [] } }
  : r.path.endsWith('/access-requests') ? { body: { requests: [] } } : null;
const shown = (fingerprint: string, title = 'Moving the depot') => ({ page: { ...PAGE, title }, images: ['file1'], left_out: [{ kind: 'task', count: 2 }, { kind: 'task_view', count: 1 }], fingerprint });

test('Share outside shows the copy and what was left out, then makes the link to exactly that copy', async () => {
  const state = { links: [] as unknown[], previews: 0 };
  const { tab, seen } = await openPage(browser, '/share', (r) => {
    if (r.path === `${LINKS}/preview`) { state.previews += 1; return { body: state.previews === 1 ? shown('a'.repeat(64)) : shown('b'.repeat(64), 'Moving the depot, new dates') }; }
    if (r.path === LINKS && r.method === 'POST') {
      if (r.body.fingerprint[0] === 'a') return { status: 409, body: { error: 'The document changed. Look at the preview again.', code: 'COPY_CHANGED' } };
      state.links = [link('one')];
      return { status: 201, body: { link: { id: 'one', expires_at: inDays(30) }, path: `/d-shared#${TOKEN}` } };
    }
    if (r.path === LINKS) return { body: { enabled: true, links: state.links } };
    if (r.path === '/api/files/file1') return { bytes: PNG, type: 'image/png' };
    return base(r);
  }, { signedIn: true });
  await tab.getByText('No links. With one, people without an account can read a copy of this doc.').waitFor();
  await tab.getByRole('button', { name: 'Share outside' }).click();
  await tab.locator('[data-outside-preview] article img').waitFor();
  assert.deepEqual(await tab.locator('[data-left-out-list] li').allInnerTexts(), ['2 tasks', '1 live task view']);
  await tab.getByRole('button', { name: 'Cancel' }).and(tab.locator(':focus')).waitFor();
  assert.equal(seen.filter((r) => r.path === LINKS && r.method === 'POST').length, 0, 'looking makes nothing');
  await tab.getByRole('button', { name: 'Ends after' }).click();
  await tab.getByText('30 days').click();
  await tab.getByRole('button', { name: 'Make link' }).click();
  await tab.getByText('The doc changed. This is the new preview: look at it again first.').waitFor();
  await tab.locator('[data-outside-preview]').getByRole('heading', { name: 'Moving the depot, new dates' }).waitFor();
  await tab.getByRole('button', { name: 'Make link' }).click();
  await tab.getByRole('heading', { name: 'Your link is ready' }).waitFor();
  assert.equal(await tab.getByRole('textbox', { name: 'Link' }).inputValue(), `${ORIGIN}/d-shared#${TOKEN}`);
  assert.deepEqual(seen.filter((r) => r.path === LINKS && r.method === 'POST').map((r) => r.body), [{ days: 30, fingerprint: 'a'.repeat(64) }, { days: 30, fingerprint: 'b'.repeat(64) }]);
  await tab.getByRole('button', { name: 'Done' }).click();
  await tab.locator('[data-document-link]').waitFor();
  await tab.context().close();
});

test('the preview loads at most three pictures at a time, shows them all, and a limit is said in words', async () => {
  const count = 9;
  const images = Array.from({ length: count }, (_, i) => `file${i}`);
  const many = { ...shown('d'.repeat(64)), images, page: { ...PAGE, content: { type: 'doc', content: images.map((_, image) => ({ type: 'image', attrs: { image, width: 40, height: 20 } })) } } };
  let previews = 0;
  const { tab, seen } = await openPage(browser, '/share', (r) => {
    if (r.path === `${LINKS}/preview`) return ++previews === 1 ? { status: 429, body: { error: 'Upload rate limit hit.', code: 'UPLOAD_RATE_LIMITED' } } : { body: many };
    if (r.path === LINKS) return { body: { enabled: true, links: [] } };
    return base(r);
  }, { signedIn: true });
  // Each picture is held until the test lets it go.
  const held: Array<() => void> = [];
  let most = 0;
  await tab.route('**/api/files/file*', async (route: any) => {
    seen.push({ method: 'GET', path: new URL(route.request().url()).pathname, body: null, headers: {} });
    await new Promise<void>((resolve) => { held.push(resolve); most = Math.max(most, held.length); });
    await route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  });
  await tab.getByRole('button', { name: 'Share outside' }).click();
  await tab.getByText('That was a lot in one minute. Wait a moment and try again.').waitFor();
  await tab.getByRole('button', { name: 'Try again' }).click();
  for (let left = count; left > 0; left -= 1) {
    const until = Date.now() + 5000;
    while (held.length < Math.min(3, left) && Date.now() < until) await tab.waitForTimeout(20);
    await tab.waitForTimeout(60);
    assert.equal(held.length, Math.min(3, left));
    held.shift()!();
  }
  await tab.waitForFunction((n: number) => document.querySelectorAll('[data-outside-preview] article img').length === n, count);
  assert.equal(most, 3);
  assert.deepEqual(seen.filter((r) => r.path.startsWith('/api/files/')).map((r) => r.path).sort(), images.map((id) => `/api/files/${id}`));
  await tab.context().close();
});

test('the link of someone who left: their name with (left), and that the doc was moved when that stopped it', async () => {
  const links = [link('one', { kept: true, maker_left: true, moved: false }), link('two', { kept: true, maker_left: true, moved: true, works: false })];
  const { tab } = await openPage(browser, '/share', (r) => (r.path === LINKS ? { body: { enabled: true, links } } : base(r)), { signedIn: true, phone: true });
  const rows = tab.locator('[data-document-link]');
  await rows.first().waitFor();
  assert.match(await rows.first().innerText(), /Ana Ruiz \(left\)/);
  assert.doesNotMatch(await rows.first().innerText(), /Doesn’t work/);
  assert.equal(await rows.first().getByRole('button', { name: /^Turn off the link .*Ana Ruiz \(left\)/ }).count(), 1);
  assert.match(await rows.nth(1).innerText(), /Doesn’t work now: this doc was moved to another drive\./);
  assert.deepEqual(await rows.nth(1).getByRole('button').allInnerTexts(), ['Turn off']);
  await tab.context().close();
});

test('the live links: copy, update the copy after its preview, turn off; one that stopped says why', async () => {
  const state = { links: [link('one', { open_count: 3, last_opened_at: inDays(-0.1) }), link('two', { created_by_name: 'Leo', works: false })] };
  const { tab, seen } = await openPage(browser, '/share', (r) => {
    if (r.path === `${LINKS}/one/copy` && r.method === 'POST') return { body: { path: `/d-shared#${TOKEN}` } };
    if (r.path === `${LINKS}/one/copy` && r.method === 'PUT') return { body: { success: true } };
    if (r.path === `${LINKS}/preview`) return { body: shown('c'.repeat(64)) };
    if (r.path === `${LINKS}/one` && r.method === 'DELETE') { state.links = state.links.slice(1); return { body: { success: true } }; }
    if (r.path === LINKS) return { body: { enabled: true, links: state.links } };
    return base(r);
  }, { signedIn: true, phone: true });
  const rows = tab.locator('[data-document-link]');
  await rows.first().waitFor();
  assert.match(await rows.first().innerText(), /Opened 3 times, last/);
  assert.match(await rows.nth(1).innerText(), /Doesn’t work now: Leo can no longer share this doc\./);
  assert.deepEqual(await rows.nth(1).getByRole('button').allInnerTexts(), ['Turn off']);
  await rows.first().getByRole('button', { name: /^Copy the link/ }).click();
  await tab.getByText('Link copied.').waitFor();
  assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), `${ORIGIN}/d-shared#${TOKEN}`);
  await rows.first().getByRole('button', { name: /^Update the copy/ }).click();
  await tab.locator('[data-outside-preview] article').waitFor();
  assert.equal(await tab.getByRole('button', { name: 'Ends after' }).count(), 0, 'the end stays');
  await tab.getByRole('button', { name: 'Update the copy' }).click();
  await tab.getByRole('heading', { name: 'Copy updated' }).waitFor();
  assert.deepEqual(seen.filter((r) => r.method === 'PUT').map((r) => r.body), [{ fingerprint: 'c'.repeat(64) }]);
  await tab.getByRole('button', { name: 'Done' }).click();
  await rows.first().getByRole('button', { name: /^Turn off/ }).click();
  await tab.getByRole('heading', { name: 'Turn off this link?' }).waitFor();
  await tab.getByRole('button', { name: 'Turn off', exact: true }).click();
  await tab.getByText('Link turned off.').waitFor();
  // The list is read again after the message.
  await rows.nth(1).waitFor({ state: 'detached' });
  assert.equal(await rows.count(), 1);
  await tab.context().close();
});

test('links off for the workspace, a list that doesn’t load and a preview that fails say so; a guest is offered nothing', async () => {
  const off = await openPage(browser, '/share', (r) => (r.path === LINKS ? { body: { enabled: false, links: [link('one', { works: false })] } } : base(r)), { signedIn: true });
  await off.tab.getByText('An owner or admin turned links off for this workspace.').waitFor();
  assert.equal(await off.tab.getByRole('button', { name: 'Share outside' }).count(), 0);
  await off.tab.context().close();
  let loads = 0;
  const broken = await openPage(browser, '/share', (r) => {
    if (r.path === LINKS) return ++loads === 1 ? { status: 500, body: { error: 'x', code: 'INTERNAL_ERROR' } } : { body: { enabled: true, links: [] } };
    return r.path === `${LINKS}/preview` ? { status: 413, body: { error: 'The document is too large to share outside', code: 'TOO_LARGE' } } : base(r);
  }, { signedIn: true });
  await broken.tab.getByText('Couldn’t load the links.').waitFor();
  await broken.tab.getByRole('button', { name: 'Try again' }).click();
  await broken.tab.getByRole('button', { name: 'Share outside' }).click();
  await broken.tab.getByText('The document is too large to share outside').waitFor();
  assert.ok(await broken.tab.getByRole('button', { name: 'Make link' }).isDisabled());
  await broken.tab.context().close();
  const guest = await openPage(browser, '/share?guest', base, { signedIn: true });
  await guest.tab.getByText('Not shared beyond the drive yet.').waitFor();
  assert.equal(await guest.tab.getByText('People outside').count(), 0);
  assert.ok(!guest.seen.some((r) => r.path.startsWith(LINKS)));
  await guest.tab.context().close();
});

test('what was left out is said in words, one or many', () => {
  assert.equal(leftOutLabel({ kind: 'document', count: 1 }), '1 doc');
  assert.equal(leftOutLabel({ kind: 'message', count: 2 }), '2 chat messages');
  assert.equal(leftOutLabel({ kind: 'something new', count: 1 }), '1 other block');
});
