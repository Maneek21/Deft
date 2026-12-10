import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * Release 164, Package P6 (010) mounted browser contract:
 * - CreateSpaceModal hides the Public space option for guests, defaults them
 *   to Private, and submits type:'private', while non-guests keep Public + Private.
 * - NotesPage hides the 'org' visibility option for guest note owners, while
 *   non-guest note owners keep Private + Org.
 *   Docs stack (165): notes are documents and /notes is only a redirect to the
 *   note's document (or to Drive). It has no editor, no visibility select and
 *   writes nothing, for a guest or a member. The test below holds that. A guest
 *   still cannot make a workspace-wide note: REST note writes answer 410, and
 *   MCP note_create and Defty's create_note refuse it (p6-guest-limits-db).
 */
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation':
    'const params = {}; export const usePathname = () => window.location.pathname; export const useParams = () => params; export const useSearchParams = () => new URLSearchParams(window.location.search); export const useRouter = () => ({ push(to) { (window.__routed ||= []).push(to); }, replace(to) { (window.__routed ||= []).push(to); }, refresh() {}, back() {}, prefetch() {} });',
  'next/link':
    "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image':
    "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

async function bundleEntry(contents: string): Promise<string> {
  const result = await build({
    stdin: { contents, resolveDir: web, loader: 'tsx' },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    loader: { '.css': 'empty' },
    define: {
      'process.env.NODE_ENV': '"test"',
      'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"',
    },
    plugins: [
      {
        name: 'next-stubs',
        setup(b: any) {
          b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({
            path: args.path,
            namespace: 'next-stub',
          }));
          b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({
            contents: NEXT_STUBS[args.path],
            loader: 'js',
            resolveDir: web,
          }));
        },
      },
    ],
  });
  return result.outputFiles[0].text;
}

async function mountCreateSpace(role: 'guest' | 'member') {
  const modalPath = path.join(web, 'src/components/create-space-modal.tsx');
  const authPath = path.join(web, 'src/lib/auth-context.tsx');
  const script = await bundleEntry(`import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${JSON.stringify(authPath)};
import { CreateSpaceModal } from ${JSON.stringify(modalPath)};
createRoot(document.getElementById('root')).render(
  createElement(AuthProvider, null, createElement(CreateSpaceModal, { onClose: () => {} })),
);`);

  const browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
  const postedSpaces: Array<Record<string, unknown>> = [];

  try {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    tab.setDefaultTimeout(8000);
    await tab.route('**/*', (route: any) => {
      const req = route.request();
      const url = new URL(req.url());
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== 'http://127.0.0.1') return route.abort();
      if (url.pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      if (url.pathname === '/api/auth/me') {
        return json({
          user: { id: `u-${role}`, name: `User ${role}`, email: `${role}@example.test`, timezone: 'UTC', role },
          org: { id: 'org', name: 'Launch Co', slug: 'launch' },
        });
      }
      if (url.pathname === '/api/spaces' && req.method() === 'POST') {
        const body = JSON.parse(req.postData() || '{}') as Record<string, unknown>;
        postedSpaces.push(body);
        return json({ id: 'space-new', name: body.name, type: body.type ?? 'public' }, 201);
      }
      return route.abort();
    });

    await tab.goto('http://127.0.0.1/chat');
    await tab.evaluate((access: string) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', access);
    }, token({ id: `u-${role}`, org_id: 'org', sid: 'session', jti: `cs-${role}` }));
    await tab.addScriptTag({ content: script });

    await tab.getByRole('heading', { name: 'Create a space' }).waitFor();
    // Wait for /api/auth/me to settle in AuthProvider
    await tab.waitForTimeout(300);

    const publicButtonCount = await tab.getByRole('button', { name: 'Public', exact: true }).count();
    const privateButtonCount = await tab.getByRole('button', { name: 'Private', exact: true }).count();
    const bodyText = await tab.locator('body').innerText();

    await tab.getByPlaceholder('e.g. engineering').fill(`room-${role}`);
    const submitted = tab.waitForResponse(
      (r: any) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/spaces',
    );
    await tab.getByRole('button', { name: 'Create Space' }).click();
    await submitted;

    return { publicButtonCount, privateButtonCount, bodyText, postedSpaces };
  } finally {
    await browser.close();
  }
}

async function mountNotesPage(role: 'guest' | 'member') {
  const noteId = 'p6-note-1';
  const documentId = 'p6-doc-1';
  const userId = `u-${role}`;
  const pagePath = path.join(web, 'src/app/(app)/notes/page.tsx');
  const authPath = path.join(web, 'src/lib/auth-context.tsx');
  const headerPath = path.join(web, 'src/components/app-header-context.tsx');
  const script = await bundleEntry(`import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import NotesPage from ${JSON.stringify(pagePath)};
import { AuthProvider } from ${JSON.stringify(authPath)};
import { AppHeaderProvider } from ${JSON.stringify(headerPath)};
createRoot(document.getElementById('root')).render(
  createElement(AuthProvider, null, createElement(AppHeaderProvider, null, createElement(NotesPage))),
);`);

  const browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
  const writes: string[] = [];

  try {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    tab.setDefaultTimeout(8000);
    await tab.route('**/*', (route: any) => {
      const req = route.request();
      const url = new URL(req.url());
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== 'http://127.0.0.1') return route.abort();
      if (url.pathname === '/notes') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      if (req.method() !== 'GET') writes.push(`${req.method()} ${url.pathname}`);
      if (url.pathname === '/api/auth/me') {
        return json({
          user: { id: userId, name: `User ${role}`, email: `${role}@example.test`, timezone: 'UTC', role },
          org: { id: 'org', name: 'Launch Co', slug: 'launch' },
        });
      }
      if (url.pathname === `/api/documents/by-legacy/note/${noteId}`) return json({ document_id: documentId });
      return route.abort();
    });

    await tab.goto(`http://127.0.0.1/notes?id=${noteId}`);
    await tab.evaluate((access: string) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', access);
    }, token({ id: userId, org_id: 'org', sid: 'session', jti: `ne-${role}` }));
    await tab.addScriptTag({ content: script });

    await tab.waitForFunction(() => ((window as any).__routed ?? []).length > 0);
    await tab.waitForTimeout(200);

    const routed = await tab.evaluate(() => (window as any).__routed as string[]);
    const visibilitySelectCount = await tab.locator('select[title="Note visibility"]').count();
    const orgOptionCount = await tab.locator('option[value="org"]').count();
    const shareNoteCount = await tab.getByRole('button', { name: 'Share note' }).count();
    return { routed, visibilitySelectCount, orgOptionCount, shareNoteCount, writes };
  } finally {
    await browser.close();
  }
}

test('010 UI: CreateSpaceModal hides Public option and submits private for guests; keeps Public for members', async () => {
  const guest = await mountCreateSpace('guest');
  assert.equal(guest.publicButtonCount, 0, 'guest must not see Public space option');
  assert.equal(guest.privateButtonCount, 1, 'guest still sees Private space option');
  assert.doesNotMatch(guest.bodyText, /Public:\s+any member/i, 'guest must not see Public space helper copy');
  assert.equal(guest.postedSpaces.length, 1);
  assert.equal(guest.postedSpaces[0]!.type, 'private', 'guest space submission must default to private');

  const member = await mountCreateSpace('member');
  assert.equal(member.publicButtonCount, 1, 'member still sees Public space option');
  assert.equal(member.privateButtonCount, 1, 'member still sees Private space option');
  assert.equal(member.postedSpaces.length, 1);
  assert.equal(member.postedSpaces[0]!.type, 'public', 'member space submission still defaults to public');
});

test('010 UI (Docs stack): /notes is a redirect for a guest and a member alike, with no visibility choice and no note write', async () => {
  for (const role of ['guest', 'member'] as const) {
    const page = await mountNotesPage(role);
    assert.deepEqual(page.routed, ['/d/p6-doc-1'], `${role}: an old note link goes to its document`);
    assert.equal(page.visibilitySelectCount, 0, `${role}: no note visibility selector`);
    assert.equal(page.orgOptionCount, 0, `${role}: no Org visibility option`);
    assert.equal(page.shareNoteCount, 0, `${role}: no note editor`);
    assert.deepEqual(page.writes, [], `${role}: the page writes nothing`);
  }
});
