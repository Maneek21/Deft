import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The real /drive/[driveId] page inside the real AuthProvider, mounted in
// Chromium with the API mocked (plan Task F11, fix round 2; plan U9a):
// - a refused role change or removal keeps the server's message on screen even
//   when the re-read that follows it fails (the message and the load error
//   are separate);
// - after the caller removes themselves, or lowers themselves to view, the
//   re-reads decide what shows: removal leaves the no-access state with no
//   cached tree, trash or edit controls; a downgrade keeps the tree and drops
//   the edit controls, the trash and the members panel.
// - U9a (design 3.1): the tabs live in ?tab= (a pick is a push, so Back
//   returns); a deep link to a tab the viewer may not see shows Documents and
//   never requests the hidden tab; search, sort by Last edited, the row menu's
//   Copy link by keyboard; the empty and no-access copy; one content width at
//   1280 px; at 390 px with touch no sideways scroll, two-line rows and 44×44
//   targets.
// The page harness: the navigable next/navigation stub (test/mounted/next-navigation.tsx,
// route params through window.__deftTestParams) and U1's appStyles in appHtml({ theme: 'dark' }).
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';

const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

let bundled: { js: string; css: string } | null = null;
async function bundle(): Promise<{ js: string; css: string }> {
  if (bundled) return bundled;
  const page = path.join(web, 'src/app/(app)/drive/[driveId]/page.tsx');
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import DriveDetailPage from ${JSON.stringify(page)};
import { AuthProvider } from ${JSON.stringify(auth)};
window.__deftTestParams = { driveId: 'd1' };
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(DriveDetailPage)));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        // The page reads and changes ?tab=: the navigable stub, not a one-line one.
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const css = await appStyles([
    'src/app/(app)/drive', 'src/components/drive', 'src/components/documents', 'src/components/page-header.tsx',
    'src/components/tab-strip.tsx', 'src/components/empty-state.tsx', 'src/components/person-avatar.tsx',
  ]);
  bundled = { js: result.outputFiles[0].text as string, css };
  return bundled;
}

type Role = 'full' | 'edit' | 'view';
type Mode = {
  /** Role the drive detail reports. */
  role: () => Role;
  /** True once the caller has lost access: drive, tree, trash and members answer 404. */
  gone: () => boolean;
  /** True once members must answer 500 (a failing re-read). */
  membersDown: () => boolean;
  onPatch: () => { status: number; body: unknown };
  onDelete: () => { status: number; body: unknown };
  /** The drive's tree (TREE when not given). */
  tree?: { folders: unknown[]; documents: unknown[] };
};

type Options = {
  /** The URL's query, e.g. "?tab=members". */
  search?: string;
  width?: number;
  height?: number;
  touch?: boolean;
  permissions?: string[];
  /** What to wait for once the page is mounted (the "Launch spec" row by default). */
  ready?: (tab: any) => Promise<unknown>;
};

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

const TREE = {
  folders: [{ id: 'f-specs', parent_folder_id: null, name: 'Specs', position: 0 }],
  documents: [
    { id: 'doc1', title: 'Launch spec', icon: null, folder_id: null, parent_document_id: null, position: 0, updated_at: '2026-11-26T00:00:00Z', last_edited_at: daysAgo(10), last_edited_by: 'u-ana' },
    { id: 'doc2', title: 'Budget', icon: null, folder_id: null, parent_document_id: null, position: 1, updated_at: '2026-11-26T00:00:00Z', last_edited_at: daysAgo(2), last_edited_by: 'u-hidden' },
    { id: 'doc3', title: 'Agenda', icon: null, folder_id: null, parent_document_id: null, position: 2, updated_at: '2026-11-26T00:00:00Z', last_edited_at: null, last_edited_by: null },
    { id: 'doc4', title: 'Retry policy', icon: null, folder_id: 'f-specs', parent_document_id: null, position: 0, updated_at: '2026-11-26T00:00:00Z', last_edited_at: daysAgo(1), last_edited_by: 'viewer' },
  ],
};

const MEMBERS = [
  { id: 'm-self', principal_type: 'user', principal_id: 'viewer', role: 'full', is_link: false, name: 'Viewer', added_by: null, created_at: '2026-11-26T00:00:00Z' },
  { id: 'm-pat', principal_type: 'user', principal_id: 'pat', role: 'edit', is_link: false, name: 'Pat', added_by: null, created_at: '2026-11-26T00:00:00Z' },
];

/** The org's people (GET /api/members): u-hidden is not among them. */
const PEOPLE = [{ id: 'viewer', name: 'Viewer' }, { id: 'u-ana', name: 'Ana Rao' }];

async function open(browser: any, mode: Mode, options: Options = {}) {
  const { js, css } = await bundle();
  const tab = await browser.newPage({
    viewport: { width: options.width ?? 1280, height: options.height ?? 800 },
    ...(options.touch ? { hasTouch: true, isMobile: true } : {}),
    ...(options.permissions ? { permissions: options.permissions } : {}),
  });
  tab.setDefaultTimeout(6000);
  /** Every API request's path. */
  const requests: string[] = [];
  tab.on('request', (request: any) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) requests.push(url.pathname);
  });
  await tab.route('**/*', (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const send = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/drive/d1') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css }) });
    if (url.pathname === '/api/auth/me') {
      return send(200, { user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: 'member' }, org: { id: 'org', name: 'Org', slug: 'org' } });
    }
    const method = request.method();
    if (url.pathname === '/api/members' && method === 'GET') return send(200, PEOPLE);
    if (url.pathname === '/api/drives' && method === 'GET') {
      return send(200, { drives: [{ id: 'd1', name: 'Plans', icon: null, kind: 'private', system_key: null, role: mode.role(), default_role: null, frozen: false, pinned: false, admin_listed: false, is_member: true, is_mine: false, owner_name: null }] });
    }
    if (/^\/api\/drives\/d1\/members\/[^/]+$/.test(url.pathname)) {
      const r = method === 'PATCH' ? mode.onPatch() : mode.onDelete();
      return send(r.status, r.body);
    }
    if (url.pathname.startsWith('/api/drives/d1') && method === 'GET') {
      if (mode.gone()) return send(404, { error: 'Drive not found', code: 'NOT_FOUND' });
      if (url.pathname === '/api/drives/d1') return send(200, { drive: { id: 'd1', name: 'Plans', icon: null, kind: 'private', role: mode.role() } });
      if (url.pathname === '/api/drives/d1/tree') return send(200, mode.tree ?? TREE);
      if (url.pathname === '/api/drives/d1/trash') return send(200, { items: [{ id: 'old1', title: 'Old draft', icon: null, deleted_at: '2026-11-25T00:00:00Z' }] });
      if (url.pathname === '/api/drives/d1/members') {
        if (mode.membersDown()) return send(500, { error: 'Failed to list the drive’s members', code: 'INTERNAL_ERROR' });
        return send(200, { members: MEMBERS, admin_changes: [], admin_path: false });
      }
    }
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/drive/d1${options.search ?? ''}`);
  await tab.evaluate((access: string) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
  }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
  await tab.addScriptTag({ content: js });
  await (options.ready ? options.ready(tab) : tab.getByRole('link', { name: 'Launch spec' }).waitFor());
  return { tab, requests };
}

const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
const still = (role: Role): Mode => ({
  role: () => role, gone: () => false, membersDown: () => false,
  onPatch: () => ({ status: 200, body: {} }), onDelete: () => ({ status: 200, body: {} }),
});
const search = (tab: any) => tab.evaluate(() => window.location.search);
const waitForSearch = (tab: any, value: string) => tab.waitForFunction((v: string) => window.location.search === v, value);
const openTab = async (tab: any, name: 'Documents' | 'Trash' | 'Members') => tab.getByRole('tab', { name: new RegExp(`^${name}`) }).click();
/** The top-level rows' names, in order. */
const topLevel = (tab: any) => tab.evaluate(() => Array.from(document.querySelectorAll('[role="treegrid"] [data-row][aria-level="1"]'))
  .map((row) => row.querySelector('[title]')?.getAttribute('title')));

test('Drive page: a refused role change or removal keeps the server message even when the re-read fails', async () => {
  const browser = await launch();
  try {
    let mutated = false;
    const { tab } = await open(browser, {
      role: () => 'full', gone: () => false, membersDown: () => mutated,
      onPatch: () => { mutated = true; return { status: 403, body: { error: 'You need full access to this drive', code: 'FORBIDDEN_ROLE' } }; },
      onDelete: () => { mutated = true; return { status: 409, body: { error: 'The owner of a personal drive keeps full access to it', code: 'PERSONAL_DRIVE_OWNER' } }; },
    });
    await openTab(tab, 'Members');
    await tab.getByRole('heading', { name: 'Members' }).waitFor();
    await tab.getByLabel('Role for Pat').selectOption('view');
    await tab.getByText('You need full access to this drive').waitFor();
    await tab.getByText('Could not load the members').waitFor();
    assert.equal(await tab.getByText('You need full access to this drive').isVisible(), true, 'the refusal stays beside the load error');
    await tab.getByRole('button', { name: 'Remove' }).first().click();
    await tab.getByText('The owner of a personal drive keeps full access to it').waitFor();
    await tab.getByText('Could not load the members').waitFor();
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page: after removing themselves the caller sees no access and no cached tree, trash or edit controls', async () => {
  const browser = await launch();
  try {
    let removed = false;
    const { tab } = await open(browser, {
      role: () => 'full', gone: () => removed, membersDown: () => false,
      onPatch: () => ({ status: 200, body: {} }),
      onDelete: () => { removed = true; return { status: 200, body: { success: true } }; },
    });
    assert.equal(await tab.getByRole('button', { name: 'New document' }).count(), 1, 'editor controls before');
    await openTab(tab, 'Trash');
    await tab.getByText('Old draft').waitFor();
    assert.equal(await tab.getByText('Old draft').count(), 1, 'trash before');
    await openTab(tab, 'Members');
    await tab.getByRole('heading', { name: 'Members' }).waitFor();
    await tab.getByRole('button', { name: 'Remove' }).first().click();
    await tab.getByText('You don\'t have access to this drive').waitFor();
    assert.equal(await tab.getByText('Launch spec').count(), 0, 'the cached tree is gone');
    assert.equal(await tab.getByText('Old draft').count(), 0, 'the cached trash is gone');
    assert.equal(await tab.getByRole('button', { name: 'New document' }).count(), 0, 'the edit controls are gone');
    assert.equal(await tab.getByRole('heading', { name: 'Members' }).count(), 0, 'and the members panel');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page: after lowering themselves to view the caller keeps the tree and loses the edit controls, trash and members', async () => {
  const browser = await launch();
  try {
    let lowered = false;
    const { tab } = await open(browser, {
      role: () => (lowered ? 'view' : 'full'), gone: () => false, membersDown: () => false,
      onPatch: () => { lowered = true; return { status: 200, body: {} }; },
      onDelete: () => ({ status: 200, body: {} }),
    });
    await openTab(tab, 'Members');
    await tab.getByLabel('Role for Viewer').selectOption('view');
    await tab.getByRole('heading', { name: 'Members' }).waitFor({ state: 'detached' });
    await tab.getByRole('link', { name: 'Launch spec' }).waitFor();
    assert.equal(await tab.getByText('Launch spec').count(), 1, 'a viewer still reads the tree');
    assert.equal(await tab.getByRole('button', { name: 'New document' }).count(), 0, 'no edit controls');
    assert.equal(await tab.getByText('Old draft').count(), 0, 'no trash');
    assert.equal(await tab.getByRole('tab', { name: /^Trash/ }).count(), 0, 'no Trash tab');
    assert.equal(await tab.getByRole('tab', { name: /^Members/ }).count(), 0, 'no Members tab');
    await waitForSearch(tab, '');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (a): the tabs switch, ?tab= follows each pick, and Back returns to the tab before', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('full'));
    assert.equal(await tab.getByRole('tab', { name: /^Documents/ }).getAttribute('aria-selected'), 'true');
    assert.equal(await tab.getByRole('tab', { name: /^Documents/ }).getAttribute('aria-controls'), 'drive-panel-documents');
    await tab.getByRole('tab', { name: /^Trash\s*1$/ }).waitFor();
    await openTab(tab, 'Trash');
    await waitForSearch(tab, '?tab=trash');
    await tab.getByText('Old draft').waitFor();
    assert.equal(await tab.getByRole('tab', { name: /^Trash/ }).getAttribute('aria-selected'), 'true');
    await openTab(tab, 'Members');
    await waitForSearch(tab, '?tab=members');
    await tab.getByRole('heading', { name: 'Members' }).waitFor();
    await tab.getByRole('tab', { name: /^Members\s*2$/ }).waitFor();
    await tab.evaluate(() => history.back());
    await waitForSearch(tab, '?tab=trash');
    await tab.getByText('Old draft').waitFor();
    assert.equal(await tab.getByRole('tab', { name: /^Trash/ }).getAttribute('aria-selected'), 'true');
    assert.equal(await tab.getByRole('tab', { name: /^Members\s*2$/ }).count(), 1, 'the members count stays once loaded');
    await tab.evaluate(() => history.back());
    await waitForSearch(tab, '');
    await tab.getByRole('link', { name: 'Launch spec' }).waitFor();
    assert.equal(await tab.getByRole('tab', { name: /^Documents/ }).getAttribute('aria-selected'), 'true');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (b): a deep link to a tab the viewer may not see shows Documents and never requests it', async () => {
  const browser = await launch();
  try {
    const editor = await open(browser, still('edit'), { search: '?tab=members' });
    await waitForSearch(editor.tab, '');
    assert.equal(await editor.tab.getByRole('tab', { name: /^Documents/ }).getAttribute('aria-selected'), 'true');
    assert.equal(await editor.tab.getByRole('tab', { name: /^Members/ }).count(), 0);
    await editor.tab.getByRole('tab', { name: /^Trash\s*1$/ }).waitFor();
    await editor.tab.waitForTimeout(300);
    assert.deepEqual(editor.requests.filter((p) => p === '/api/drives/d1/members'), [], 'an editor never asks for the members');
    await editor.tab.close();

    const viewer = await open(browser, still('view'), { search: '?tab=trash' });
    await waitForSearch(viewer.tab, '');
    assert.equal(await viewer.tab.getByRole('tab', { name: /^Documents/ }).getAttribute('aria-selected'), 'true');
    assert.equal(await viewer.tab.getByRole('tab', { name: /^Trash/ }).count(), 0);
    await viewer.tab.waitForTimeout(300);
    assert.deepEqual(viewer.requests.filter((p) => p === '/api/drives/d1/trash'), [], 'a viewer never asks for the trash');
    assert.deepEqual(viewer.requests.filter((p) => p === '/api/drives/d1/members'), []);
    await viewer.tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (c, d): search shows only matching rows with their path; Last edited puts the newest first', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('edit'));
    assert.deepEqual(await topLevel(tab), ['Specs', 'Launch spec', 'Budget', 'Agenda'], 'the drive order');
    await tab.getByLabel('Search this drive').fill('retry');
    await tab.getByRole('button', { name: 'Clear search' }).first().waitFor();
    const rows = tab.locator('[role="treegrid"] [data-row]');
    assert.equal(await rows.count(), 1);
    assert.match(await rows.first().innerText(), /Retry policy[\s\S]*Specs/);
    assert.equal(await tab.getByText('Launch spec').count(), 0);
    await tab.getByLabel('Search this drive').fill('nothing like this');
    await tab.getByText('No documents match “nothing like this”.').waitFor();
    await tab.getByRole('button', { name: 'Clear search' }).last().click();
    await tab.getByRole('link', { name: 'Launch spec' }).waitFor();

    await tab.getByRole('button', { name: 'Last edited' }).click();
    assert.equal(await tab.locator('[role="columnheader"]', { hasText: 'Last edited' }).getAttribute('aria-sort'), 'descending');
    assert.deepEqual(await topLevel(tab), ['Specs', 'Budget', 'Launch spec', 'Agenda'], 'newest first, folders first, never edited last');
    // The hidden editor's cell is empty; a named one shows the name, never an id.
    assert.equal(await tab.getByText('u-hidden').count(), 0);
    await tab.getByText('Ana Rao').first().waitFor();
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (e): the row menu by keyboard copies the document link', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('edit'), { permissions: ['clipboard-read', 'clipboard-write'] });
    await tab.locator('[data-row]', { has: tab.getByRole('link', { name: 'Launch spec' }) }).focus();
    await tab.keyboard.press('Tab');
    assert.equal(await tab.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Actions for Launch spec');
    await tab.keyboard.press('Enter');
    await tab.getByRole('menuitem', { name: 'Copy link' }).waitFor();
    await tab.waitForFunction(() => document.activeElement?.textContent === 'Open');
    await tab.keyboard.press('ArrowDown');
    await tab.keyboard.press('Enter');
    await tab.getByText('Link copied.').waitFor();
    assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), `${ORIGIN}/d/doc1`);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (f): the empty copy for an editor and a viewer, and the no-access copy', async () => {
  const browser = await launch();
  try {
    const empty = { folders: [], documents: [] };
    const editor = await open(browser, { ...still('edit'), tree: empty }, { ready: (t) => t.getByText('This drive is empty').waitFor() });
    await editor.tab.getByText('Documents and folders you add here are shared with everyone who has access to the drive.').waitFor();
    assert.equal(await editor.tab.getByRole('button', { name: 'Start from a template' }).count(), 0, 'only once U12b wires it');
    await editor.tab.close();

    const viewer = await open(browser, { ...still('view'), tree: empty }, { ready: (t) => t.getByText('Nothing here yet').waitFor() });
    await viewer.tab.getByText('When someone adds a document, it shows up here.').waitFor();
    assert.equal(await viewer.tab.getByRole('button', { name: 'New document' }).count(), 0);
    await viewer.tab.close();

    const outside = await open(browser, { ...still('view'), gone: () => true }, { ready: (t) => t.getByText('You don\'t have access to this drive').waitFor() });
    await outside.tab.getByText('Ask someone with full access to add you.').waitFor();
    assert.equal(await outside.tab.getByRole('link', { name: 'All drives' }).getAttribute('href'), '/drive');
    await outside.tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (g): at 1280×800 the header and the table share one right edge', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('full'), { width: 1280, height: 800 });
    const header = await tab.locator('header').first().boundingBox();
    const table = await tab.locator('[role="treegrid"]').boundingBox();
    assert.ok(header && table);
    assert.ok(Math.abs((header.x + header.width) - (table.x + table.width)) <= 1, `header ends at ${header.x + header.width}, table at ${table.x + table.width}`);
    assert.ok(header.width <= 1120, 'within the one content width');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (h): at 390×844 with touch nothing scrolls sideways, rows show line 2 and every target is 44×44', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('full'), { width: 390, height: 844, touch: true });
    assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= 390), 'no sideways scroll');
    const launchRow = tab.locator('[data-row]', { has: tab.getByRole('link', { name: 'Launch spec' }) });
    const lineTwo = launchRow.locator('[data-l2]');
    assert.equal(await lineTwo.isVisible(), true, 'line 2 shows');
    assert.match(await lineTwo.innerText(), / · Ana Rao$/);
    assert.equal(await tab.locator('[role="columnheader"]').first().isVisible(), false, 'the column headers hide');
    await tab.getByRole('button', { name: 'Sort' }).waitFor();
    await tab.getByRole('button', { name: 'New folder' }).waitFor();
    const sizes = await tab.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>(
      '[role="treegrid"] [data-row], [role="treegrid"] button[aria-expanded], [role="treegrid"] button[aria-haspopup="menu"], header button',
    )).map((el) => {
      const box = el.getBoundingClientRect();
      return { name: el.getAttribute('aria-label') ?? el.textContent, width: box.width, height: box.height };
    }));
    assert.ok(sizes.length >= 8);
    for (const size of sizes) assert.ok(size.width >= 44 && size.height >= 44, `${size.name} is ${size.width}×${size.height}`);
    await tab.close();
  } finally {
    await browser.close();
  }
});
