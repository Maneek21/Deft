// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { tapSize } from '../../test/mounted/tap-area';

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
// - U9b (design 3.1, review focus C4): the Members tab and its add row only
//   for full access or the admin path (and no members request otherwise); an
//   admin on the admin path adds themselves (P7) and the drive re-reads;
//   self-removal and self-downgrade through the role MenuSelect; Restore,
//   Move… and Delete each re-read the drive; the owner's row on My drive is
//   plain "Owner".
// - U12b (design 3.11): the empty drive's "Start from a template" opens the
//   "New document" gallery, and picking Meeting notes posts the built-in
//   template.
// The page harness: the navigable next/navigation stub (test/mounted/next-navigation.tsx,
// route params through window.__deftTestParams) and U1's appStyles in appHtml({ theme: 'dark' }).
// A test may set SWR's retry timing through window.__deftTestSwr (options.swr): SWRConfig wraps
// the page, empty (the defaults) unless a test sets it, so a retry can be seen within the test.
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
import { SWRConfig } from 'swr';
import { AuthProvider } from ${JSON.stringify(auth)};
window.__deftTestParams = { driveId: 'd1' };
createRoot(document.getElementById('root')).render(createElement(SWRConfig, { value: window.__deftTestSwr ?? {} },
  createElement(AuthProvider, null, createElement(DriveDetailPage))));`,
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
    'src/components/tab-strip.tsx', 'src/components/empty-state.tsx', 'src/components/person-avatar.tsx', 'src/components/controls',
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
  /** The drive's tree (TREE when not given). Restore, delete and move change it as the server would. */
  tree?: { folders: unknown[]; documents: unknown[] };
  /** The signed-in person's workspace role ('member' when not given). */
  userRole?: 'owner' | 'admin' | 'member';
  /** True while the drive answers 403 to the caller but its members answer the admin path. */
  adminPath?: () => boolean;
  /** The drive is the caller's own personal drive (My drive). */
  personal?: boolean;
  /** The drive's members (MEMBERS when not given). */
  members?: () => unknown[];
  /** A move makes the document's links for people outside work again. */
  linksWorkAgain?: boolean;
  /** More drives in the caller's list (move targets). */
  extraDrives?: unknown[];
  /** POST /api/drives/d1/members (201 when not given). */
  onAdd?: (body: any) => { status: number; body: unknown };
  /** The drive's trash ("Old draft" when not given). */
  trash?: Array<Record<string, unknown>>;
  /** The trash GET's status (200 when not given); anything else answers an error. */
  trashStatus?: () => number;
  /** POST /api/documents (201 with document new1 when not given). */
  onCreate?: (body: any) => { status: number; body: unknown };
  /** The drive's name, kind and default role, and the workspace's name (polish2 D5: a shared drive's access line). */
  shared?: { name: string; defaultRole: 'view' | 'comment' | 'edit'; orgName: string };
  /** Drive Home: the caller's starred document ids (none when not given); a star or unstar changes it as the server would. */
  stars?: Set<string>;
  /** The favourites GET's status (200 when not given); anything else answers an error. */
  starsStatus?: number;
  /** Files in drives on, with these files in d1, the caller's starred file ids, and the starred files GET's status (200). */
  files?: { rows: Array<Record<string, unknown>>; stars: Set<string>; status?: number };
  /** PATCH of a file: a move (nothing answers when not given). */
  onFilePatch?: () => { status: number; body: unknown };
  /** What GET /api/doc-folders/:id/contents says a chat has in the folder and the drive (nothing when not given). */
  chatFolders?: { inside: number; in_drive: boolean };
  /** Import and New spreadsheet are offered too (GET /api/documents/capabilities). */
  importAndSheets?: boolean;
  /** Whether /api/auth/me reports the workspace as paused. */
  paused?: boolean;
  /** Additional drive trees keyed by drive id (d2, etc.). */
  extraTrees?: Record<string, { folders: unknown[]; documents: unknown[] }>;
  /** Optional custom handler for GET /api/drives/d1/tree. */
  onTree?: () => { status: number; body: unknown } | null;
  /** Optional custom async handler for POST /api/documents/:id/move. */
  onMove?: (
    id: string,
    body: { drive_id: string; folder_id?: string | null; parent_document_id?: string | null },
    store: { folders: unknown[]; documents: Array<Record<string, unknown>> },
  ) => Promise<{ status: number; body: unknown } | null>;
};

/** GET /api/document-templates: the six built-in templates, one workspace template, no personal ones. */
const TEMPLATE_LIST = {
  builtin: [
    { key: 'meeting_notes', title: 'Meeting notes' }, { key: 'spec', title: 'Spec' }, { key: 'one_on_one', title: '1:1' },
    { key: 'retro', title: 'Retro' }, { key: 'proposal', title: 'Proposal' }, { key: 'handbook_page', title: 'Handbook page' },
  ],
  workspace: [{ id: 'tpl-1', title: 'Incident review', drive_name: 'Engineering' }],
  personal: [],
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
  /** SWR's error-retry / focus timing for this tab (SWR's defaults when not given). */
  swr?: {
    errorRetryInterval?: number;
    errorRetryCount?: number;
    focusThrottleInterval?: number;
    dedupingInterval?: number;
  };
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
  const tab = await browser.newPage({ reducedMotion: 'reduce',
    viewport: { width: options.width ?? 1280, height: options.height ?? 800 },
    ...(options.touch ? { hasTouch: true, isMobile: true } : {}),
    ...(options.permissions ? { permissions: options.permissions } : {}),
  });
  tab.setDefaultTimeout(6000);
  /** Every API request's path. */
  const requests: string[] = [];
  /** Every API GET and every API answer, in order: "GET <path>" and "<status> <path>". */
  const events: string[] = [];
  tab.on('request', (request: any) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) requests.push(url.pathname);
    if (url.pathname.startsWith('/api/') && request.method() === 'GET') events.push(`GET ${url.pathname}`);
  });
  tab.on('response', (response: any) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith('/api/')) events.push(`${response.status()} ${url.pathname}`);
  });
  // The drive's documents and trash as the server holds them: restore, delete and move change them.
  const source = mode.tree ?? TREE;
  const store = {
    folders: [...source.folders],
    documents: [...source.documents] as Array<Record<string, unknown>>,
    folderTrash: [] as Array<Record<string, any>>,
    trash: [...(mode.trash ?? [{ id: 'old1', title: 'Old draft', icon: null, deleted_at: '2026-11-25T00:00:00Z' }])],
  };
  const personal = mode.personal === true;
  const accessToken = token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' });
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const send = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/drive/d1') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css }) });
    if (url.pathname === '/api/auth/refresh' && request.method() === 'POST') {
      return send(200, { accessToken, refreshToken: accessToken });
    }
    if (url.pathname === '/api/auth/me') {
      return send(200, {
        user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: mode.userRole ?? 'member' },
        org: { id: 'org', name: mode.shared?.orgName ?? 'Org', slug: 'org' },
        ...(mode.paused ? { paused: { reason: 'read_only' } } : {}),
      });
    }
    const method = request.method();
    const adminPath = mode.adminPath?.() === true;
    if (url.pathname === '/api/members' && method === 'GET') return send(200, PEOPLE);
    if (url.pathname === '/api/spaces' && method === 'GET') return send(200, []);
    if (url.pathname === '/api/document-templates' && method === 'GET') return send(200, TEMPLATE_LIST);
    // Drive Home: the row menu's Favourites (GET /api/documents/favorites, POST and DELETE /api/documents/:id/favorite).
    if (url.pathname === '/api/documents/favorites' && method === 'GET') {
      if ((mode.starsStatus ?? 200) !== 200) return send(mode.starsStatus!, { error: 'down', code: 'INTERNAL' });
      return send(200, { documents: [...(mode.stars ?? [])].map((id) => ({
        id, title: id, icon: null, drive_id: 'd1', folder_id: null, parent_document_id: null, last_edited_at: null,
        updated_at: '2026-12-07T00:00:00.000Z', favorited_at: '2026-12-07T00:00:00.000Z',
      })) });
    }
    if (url.pathname === '/api/documents/capabilities' && mode.importAndSheets) return send(200, { sheets_enabled: true, import_export_enabled: true });
    // The server always answers this; off unless the case gives files. (No answer means "unknown": no Trash total.)
    if (url.pathname === '/api/drive-files/capabilities') return send(200, { files_enabled: mode.files !== undefined, max_file_bytes: 1e8 });
    if (url.pathname === '/api/drive-files' && method === 'GET' && mode.files) return send(200, { files: mode.files.rows });
    if (url.pathname === '/api/drive-files/favorites' && method === 'GET' && mode.files) {
      if ((mode.files.status ?? 200) !== 200) return send(mode.files.status!, { error: 'down', code: 'INTERNAL' });
      const starredFiles = mode.files.stars;
      return send(200, { files: mode.files.rows.filter((row) => starredFiles.has(row.id as string))
        .map((row) => ({ ...row, favorited_at: '2026-12-07T00:00:00.000Z' })) });
    }
    if (/^\/api\/drive-files\/[^/]+$/.test(url.pathname) && method === 'PATCH' && mode.onFilePatch) {
      const r = mode.onFilePatch();
      return send(r.status, r.body);
    }
    const fileStar = /^\/api\/drive-files\/([^/]+)\/favorite$/.exec(url.pathname);
    if (fileStar && mode.files && (method === 'POST' || method === 'DELETE')) {
      if (method === 'POST') mode.files.stars.add(decodeURIComponent(fileStar[1])); else mode.files.stars.delete(decodeURIComponent(fileStar[1]));
      return send(200, { ok: true });
    }
    const star = /^\/api\/documents\/([^/]+)\/favorite$/.exec(url.pathname);
    if (star && mode.stars && (method === 'POST' || method === 'DELETE')) {
      if (method === 'POST') mode.stars.add(decodeURIComponent(star[1])); else mode.stars.delete(decodeURIComponent(star[1]));
      return send(200, { ok: true });
    }
    if (url.pathname === '/api/documents' && method === 'POST') {
      const r = mode.onCreate ? mode.onCreate(request.postDataJSON()) : { status: 201, body: { document: { id: 'new1' } } };
      return send(r.status, r.body);
    }
    if (url.pathname === '/api/drives' && method === 'GET') {
      if (mode.gone()) return send(200, { drives: mode.extraDrives ?? [] });
      return send(200, { drives: [
        {
          id: 'd1', name: personal ? 'My drive' : mode.shared?.name ?? 'Plans', icon: null, kind: personal ? 'personal' : mode.shared ? 'workspace' : 'private', system_key: null,
          role: adminPath ? null : mode.role(), default_role: mode.shared?.defaultRole ?? null, frozen: false, pinned: false, admin_listed: adminPath,
          is_member: !adminPath, is_mine: personal, owner_name: personal ? 'Viewer' : null,
        },
        ...(mode.extraDrives ?? []),
      ] });
    }
    if (url.pathname === '/api/drives/d1/members' && method === 'POST') {
      const r = mode.onAdd ? mode.onAdd(request.postDataJSON()) : { status: 201, body: { member: {} } };
      return send(r.status, r.body);
    }
    if (/^\/api\/drives\/d1\/members\/[^/]+$/.test(url.pathname)) {
      const r = method === 'PATCH' ? mode.onPatch() : mode.onDelete();
      return send(r.status, r.body);
    }
    const restoreMatch = /^\/api\/documents\/([^/]+)\/restore$/.exec(url.pathname);
    if (restoreMatch && method === 'POST') {
      const item = store.trash.find((t) => t.id === restoreMatch[1]);
      store.trash = store.trash.filter((t) => t.id !== restoreMatch[1]);
      if (item) {
        store.documents.push({
          id: item.id, title: item.title, icon: null, folder_id: null, parent_document_id: null, position: 9,
          updated_at: '2026-11-26T00:00:00Z', last_edited_at: null, last_edited_by: null,
        });
      }
      return send(200, { success: true });
    }
    const moveMatch = /^\/api\/documents\/([^/]+)\/move$/.exec(url.pathname);
    if (moveMatch && method === 'POST') {
      const body = request.postDataJSON() as { drive_id: string; folder_id?: string | null; parent_document_id?: string | null };
      if (mode.onMove) {
        const custom = await mode.onMove(moveMatch[1], body, store);
        if (custom) {
          return send(custom.status, custom.body);
        }
      }
      if (body.drive_id !== 'd1') {
        store.documents = store.documents.filter((d) => d.id !== moveMatch[1]);
      } else {
        store.documents = store.documents.map((d) => (
          d.id === moveMatch[1]
            ? { ...d, folder_id: body.folder_id ?? null, parent_document_id: body.parent_document_id ?? null }
            : d
        ));
      }
      return send(200, { moved_ids: [moveMatch[1]], links_work_again: mode.linksWorkAgain === true });
    }
    const documentMatch = /^\/api\/documents\/([^/]+)$/.exec(url.pathname);
    if (documentMatch && method === 'DELETE') {
      const doc = store.documents.find((d) => d.id === documentMatch[1]);
      store.documents = store.documents.filter((d) => d.id !== documentMatch[1]);
      if (doc) store.trash.push({ id: doc.id, title: doc.title, icon: null, deleted_at: new Date().toISOString() });
      return send(200, { success: true });
    }
    const folderMatch = /^\/api\/doc-folders\/([^/]+)(\/contents|\/trash|\/restore)?$/.exec(url.pathname);
    if (folderMatch) {
      const [, id, action] = folderMatch;
      const folders = store.folders as Array<Record<string, any>>;
      const contents = { folders: folders.filter((f) => f.parent_folder_id === id).length, documents: store.documents.filter((d) => d.folder_id === id).length, files: 0 };
      if (action === '/contents') return send(200, { contents, chat_folders: mode.chatFolders ?? { inside: 0, in_drive: false } });
      if (action === '/trash' && method === 'POST') {
        store.folderTrash.push({ ...folders.find((f) => f.id === id)!, deleted_at: new Date().toISOString(), contents, kept: store.documents.filter((d) => d.folder_id === id) });
        store.folders = folders.filter((f) => f.id !== id);
        store.documents = store.documents.filter((d) => d.folder_id !== id);
        return send(200, { contents });
      }
      if (action === '/restore' && method === 'POST') {
        const { kept, ...folder } = store.folderTrash.find((f) => f.id === id)!;
        store.folderTrash = store.folderTrash.filter((f) => f.id !== id);
        store.folders.push(folder);
        store.documents.push(...kept);
        return send(200, { success: true, links_work_again: false });
      }
      if (!action && method === 'PATCH') {
        store.folders = folders.map((f) => (f.id === id ? { ...f, ...request.postDataJSON() } : f));
        return send(200, { folder: {} });
      }
    }
    const extraTreeMatch = /^\/api\/drives\/(d[2-9])\/tree$/.exec(url.pathname);
    if (extraTreeMatch && method === 'GET') {
      return send(200, mode.extraTrees?.[extraTreeMatch[1]] ?? { folders: [], documents: [] });
    }
    if (url.pathname.startsWith('/api/drives/d1') && method === 'GET') {
      if (mode.gone()) return send(404, { error: 'Drive not found', code: 'NOT_FOUND' });
      if (url.pathname === '/api/drives/d1/members') {
        if (mode.membersDown()) return send(500, { error: 'Failed to list the drive’s members', code: 'INTERNAL_ERROR' });
        return send(200, { members: mode.members ? mode.members() : MEMBERS, admin_changes: [], admin_path: adminPath });
      }
      if (adminPath) return send(403, { error: 'You don’t have access to this drive', code: 'FORBIDDEN' });
      if (url.pathname === '/api/drives/d1') {
        return send(200, { drive: { id: 'd1', name: personal ? 'My drive' : mode.shared?.name ?? 'Plans', icon: null, kind: personal ? 'personal' : mode.shared ? 'workspace' : 'private', role: mode.role() } });
      }
      if (url.pathname === '/api/drives/d1/tree') {
        const customTree = mode.onTree?.() ?? null;
        if (customTree) {
          return send(customTree.status, customTree.body);
        }
        return send(200, { folders: store.folders, documents: store.documents });
      }
      if (url.pathname === '/api/drives/d1/trash') {
        const status = mode.trashStatus?.() ?? 200;
        if (status === 403) return send(403, { error: 'You need edit access to this drive', code: 'FORBIDDEN_ROLE' });
        if (status === 404) return send(404, { error: 'Drive not found', code: 'NOT_FOUND' });
        if (status !== 200) return send(status, { error: 'Failed to list the trash', code: 'INTERNAL_ERROR' });
        return send(200, { items: store.trash, folders: store.folderTrash });
      }
    }
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/drive/d1${options.search ?? ''}`);
  await tab.evaluate((access: string) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
  }, accessToken);
  if (options.swr) await tab.evaluate((swr: unknown) => { (window as any).__deftTestSwr = swr; }, options.swr);
  await tab.addScriptTag({ content: js });
  await (options.ready ? options.ready(tab) : tab.getByRole('link', { name: 'Launch spec' }).waitFor());
  return { tab, requests, events };
}

/** Polls a condition on the Node side (real time), failing after `ms`. */
async function waitUntil(condition: () => boolean, message: string, ms = 3000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
const FILE_ROW = {
  id: 'file-1', drive_id: 'd1', folder_id: null, name: 'Budget.xlsx', size_bytes: 12_700, mime_type: 'application/octet-stream', kind: 'binary',
  version_count: 1, preview: 'none', download_only: false, created_by: null, created_at: '2026-12-01T00:00:00.000Z', updated_by: null,
  updated_at: '2026-12-02T00:00:00.000Z',
};
const still = (role: Role): Mode => ({
  role: () => role, gone: () => false, membersDown: () => false,
  onPatch: () => ({ status: 200, body: {} }), onDelete: () => ({ status: 200, body: {} }),
});
/**
 * A MenuSelect trigger's name: its field, then ": {chosen value}" (final review I2, WCAG 2.5.3). Matches "Role for Pat:
 * Can edit" for "Role for Pat", never "Role for Patricia: …".
 */
const picker = (field: string) => {
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return { name: new RegExp(`^${escaped}(?:: |$)`) };
};
/** Picks an item from a role MenuSelect ("Role for {name}"): a role, or "Remove from drive". */
const chooseRole = async (tab: any, field: string, item: string) => {
  await tab.getByRole('button', picker(field)).click();
  await tab.getByRole(item === 'Remove from drive' ? 'menuitem' : 'menuitemradio', { name: item }).click();
};
const search = (tab: any) => tab.evaluate(() => window.location.search);
const waitForSearch = (tab: any, value: string) => tab.waitForFunction((v: string) => window.location.search === v, value);
const openTab = async (tab: any, name: 'Documents' | 'Trash' | 'Members') => tab.getByRole('tab', { name: new RegExp(`^${name}`) }).click();
/** The top-level rows' names, in order. */
const topLevel = (tab: any) => tab.evaluate(() => Array.from(document.querySelectorAll('[role="treegrid"] [data-row][aria-level="1"]'))
  .map((row) => row.querySelector('[title]')?.getAttribute('title')));

test('Drive page (U9b e): a refused role change or removal keeps the server message even when the re-read fails, and no outdated role', async () => {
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
    await chooseRole(tab, 'Role for Pat', 'Can view');
    await tab.getByText('You need full access to this drive').waitFor();
    await tab.getByText('Could not load the members').waitFor();
    assert.equal(await tab.getByText('You need full access to this drive').isVisible(), true, 'the refusal stays beside the load error');
    // Nothing optimistic: the refused role never shows.
    assert.equal((await tab.getByRole('button', picker('Role for Pat')).innerText()).trim(), 'Can edit');
    await chooseRole(tab, 'Role for Pat', 'Remove from drive');
    await tab.getByText('The owner of a personal drive keeps full access to it').waitFor();
    await tab.getByText('Could not load the members').waitFor();
    assert.equal(await tab.getByText('Pat', { exact: true }).count(), 1, 'the refused removal leaves the row');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (U9b c): after removing themselves the caller sees no access and no cached tree, trash or edit controls', async () => {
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
    await tab.getByText('Viewer (you)').waitFor();
    await chooseRole(tab, 'Role for Viewer', 'Remove from drive');
    await tab.getByText('You don\'t have access to this drive').waitFor();
    assert.equal(await tab.getByText('Launch spec').count(), 0, 'the cached tree is gone');
    assert.equal(await tab.getByText('Old draft').count(), 0, 'the cached trash is gone');
    assert.equal(await tab.getByRole('button', { name: 'New document' }).count(), 0, 'the edit controls are gone');
    assert.equal(await tab.getByRole('heading', { name: 'Members' }).count(), 0, 'and the members panel');
    assert.equal(await tab.getByRole('tab', { name: /^Trash/ }).count(), 0, 'and the Trash tab');
    assert.equal(await tab.getByRole('button', { name: /^Actions for/ }).count(), 0, 'and every row menu');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (U9b d): after lowering themselves to view the caller keeps the tree and loses the edit controls, trash and members', async () => {
  const browser = await launch();
  try {
    let lowered = false;
    const { tab } = await open(browser, {
      role: () => (lowered ? 'view' : 'full'), gone: () => false, membersDown: () => false,
      onPatch: () => { lowered = true; return { status: 200, body: {} }; },
      onDelete: () => ({ status: 200, body: {} }),
    });
    await openTab(tab, 'Trash');
    await waitForSearch(tab, '?tab=trash');
    await tab.getByText('Old draft').waitFor();
    await openTab(tab, 'Members');
    await waitForSearch(tab, '?tab=members');
    await tab.getByRole('heading', { name: 'Members' }).waitFor();
    await chooseRole(tab, 'Role for Viewer', 'Can view');
    await tab.getByRole('heading', { name: 'Members' }).waitFor({ state: 'detached' });
    await tab.getByRole('link', { name: 'Launch spec' }).waitFor();
    assert.equal(await tab.getByText('Launch spec').count(), 1, 'a viewer still reads the tree');
    assert.equal(await tab.getByRole('button', { name: 'New document' }).count(), 0, 'no edit controls');
    assert.equal(await tab.getByText('Old draft').count(), 0, 'no trash');
    assert.equal(await tab.getByRole('tab', { name: /^Trash/ }).count(), 0, 'no Trash tab');
    assert.equal(await tab.getByRole('tab', { name: /^Members/ }).count(), 0, 'no Members tab');
    await waitForSearch(tab, '');
    // Back to the Trash tab that was open before: a viewer may not see it, so it falls back to Documents.
    const landedOn = await tab.evaluate(() => new Promise<string>((resolve) => {
      window.addEventListener('popstate', () => resolve(window.location.search), { once: true });
      history.back();
    }));
    assert.equal(landedOn, '?tab=trash');
    await waitForSearch(tab, '');
    assert.equal(await tab.getByRole('tab', { name: /^Documents/ }).getAttribute('aria-selected'), 'true');
    assert.equal(await tab.getByText('Old draft').count(), 0, 'no cached trash');
    await tab.getByRole('link', { name: 'Launch spec' }).waitFor();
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
    // Final review M4: only the selected tab names a panel, the one that exists.
    await tab.getByRole('tab', { name: /^Trash\s*1$/ }).waitFor();
    assert.equal(await tab.getByRole('tab', { name: /^Trash/ }).getAttribute('aria-controls'), null);
    assert.equal(await tab.locator('#drive-panel-documents[role="tabpanel"]').count(), 1);
    // Final review M5: the static "You: {role}" is a badge, not the interactive pill.
    const badge = tab.locator('[data-role-badge]');
    assert.match(await badge.innerText(), /^You: /);
    assert.doesNotMatch((await badge.getAttribute('class')) ?? '', /deft-pill/);
    assert.equal(await tab.locator('header .deft-pill').count(), 0);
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
    // At desktop width that is the visible Edited by cell (the phone-only line 2 is hidden here; case h covers it at 390 px).
    assert.equal(await tab.getByText('u-hidden').count(), 0);
    const editedBy = (title: string) => tab.locator('[data-row]', { has: tab.getByRole('link', { name: title, exact: true }) }).locator('[data-col="edited-by"]');
    await editedBy('Launch spec').getByText('Ana Rao').waitFor();
    assert.equal(await editedBy('Launch spec').isVisible(), true);
    assert.equal((await editedBy('Budget').innerText()).trim(), '', 'the hidden editor leaves the cell empty');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (e): the row menu by keyboard copies the document link', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('edit'), { permissions: ['clipboard-read', 'clipboard-write'] });
    const row = tab.locator('[data-row]', { has: tab.getByRole('link', { name: 'Launch spec' }) });
    // Final review M4: the row menu is no tab stop (the treegrid pattern). Tab leaves the grid; ArrowRight reaches the
    // menu, and ArrowLeft returns to the row.
    await row.focus();
    await tab.keyboard.press('Tab');
    assert.notEqual(await tab.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Actions for Launch spec');
    assert.equal(await tab.evaluate(() => Boolean(document.activeElement?.closest('[role="treegrid"]'))), false, 'Tab leaves the grid');
    await row.focus();
    await tab.keyboard.press('ArrowRight');
    assert.equal(await tab.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Actions for Launch spec');
    await tab.keyboard.press('ArrowLeft');
    assert.equal(await row.evaluate((el: Element) => el === document.activeElement), true, 'ArrowLeft returns to the row');
    await tab.keyboard.press('ArrowRight');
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

test('Drive page (DRIVEHOME): the row menu adds a document to Favourites and removes it, and a starred row shows a star', async () => {
  const browser = await launch();
  // The star is on the screen before the answer has come.
  const answered = async (events: string[], line: string) => {
    for (let n = 0; n < 250 && !events.includes(line); n += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(events.includes(line), `${line}: the star was posted`);
  };
  try {
    const stars = new Set<string>();
    const { tab, events } = await open(browser, { ...still('view'), stars });
    const row = tab.locator('[data-row]', { has: tab.getByRole('link', { name: 'Launch spec' }) });
    assert.equal(await row.locator('[data-starred]').count(), 0, 'no star before');
    // A viewer may star: a star is per person and changes nothing in the drive.
    await tab.getByRole('button', { name: 'Actions for Launch spec' }).click();
    await tab.getByRole('menuitem', { name: 'Add to Favourites' }).click();
    await row.locator('[data-starred]').waitFor();
    assert.deepEqual([...stars], ['doc1']);
    await answered(events, '200 /api/documents/doc1/favorite');
    assert.match(await row.innerText(), /Favourite/, 'the star is named for a screen reader');
    await tab.getByRole('button', { name: 'Actions for Launch spec' }).click();
    await tab.getByRole('menuitem', { name: 'Remove from Favourites' }).click();
    await tab.waitForFunction(() => document.querySelectorAll('[data-starred]').length === 0);
    assert.deepEqual([...stars], []);
    await tab.close();
    // A file row's menu stars the file through the files API.
    const fileStars = new Set<string>();
    const withFiles = await open(browser, { ...still('view'), stars: new Set(), files: { stars: fileStars, rows: [FILE_ROW] } });
    const fileRow = withFiles.tab.locator('[data-row]', { has: withFiles.tab.getByRole('link', { name: 'Budget.xlsx' }) });
    await fileRow.waitFor();
    await withFiles.tab.getByRole('button', { name: 'Actions for Budget.xlsx' }).click();
    await withFiles.tab.getByRole('menuitem', { name: 'Add to Favourites' }).click();
    await fileRow.locator('[data-starred]').waitFor();
    assert.deepEqual([...fileStars], ['file-1']);
    await answered(withFiles.events, '200 /api/drive-files/file-1/favorite');
    await withFiles.tab.getByRole('button', { name: 'Actions for Budget.xlsx' }).click();
    await withFiles.tab.getByRole('menuitem', { name: 'Remove from Favourites' }).click();
    await withFiles.tab.waitForFunction(() => document.querySelectorAll('[data-starred]').length === 0);
    assert.deepEqual([...fileStars], []);
    await withFiles.tab.close();

    // The starred files can't be read: no Favourites item on the file, while the document's (its list answered) is there.
    const filesDown = await open(browser, { ...still('view'), stars: new Set(), files: { stars: new Set(), status: 500, rows: [FILE_ROW] } });
    await filesDown.tab.getByRole('link', { name: 'Budget.xlsx' }).waitFor();
    await waitUntil(() => filesDown.events.includes('500 /api/drive-files/favorites'), 'the starred files answered 500');
    await filesDown.tab.getByRole('button', { name: 'Actions for Budget.xlsx' }).click();
    await filesDown.tab.getByRole('menuitem', { name: 'Copy link' }).waitFor();
    assert.equal(await filesDown.tab.getByRole('menuitem', { name: /Favourites/ }).count(), 0, 'the file’s star waits');
    await filesDown.tab.keyboard.press('Escape');
    await filesDown.tab.getByRole('button', { name: 'Actions for Launch spec' }).click();
    await filesDown.tab.getByRole('menuitem', { name: 'Add to Favourites' }).waitFor();
    await filesDown.tab.close();

    // While the stars can't be read, the menu offers no Favourites item rather than a guess.
    const down = await open(browser, { ...still('view'), stars: new Set(['doc1']), starsStatus: 500 });
    await down.tab.getByRole('button', { name: 'Actions for Launch spec' }).click();
    await down.tab.getByRole('menuitem', { name: 'Copy link' }).waitFor();
    assert.equal(await down.tab.getByRole('menuitem', { name: /Favourites/ }).count(), 0);
    assert.equal(await down.tab.locator('[data-starred]').count(), 0);
    await down.tab.close();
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
    // U12b wires the empty state's second action to the New document gallery.
    assert.equal(await editor.tab.getByRole('button', { name: 'Start from a template' }).count(), 1);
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

test('Drive page (U12b): the empty drive\'s "Start from a template" opens the New document gallery; Meeting notes creates from it', async () => {
  const browser = await launch();
  try {
    const empty = { folders: [], documents: [] };
    const { tab } = await open(browser, { ...still('edit'), tree: empty }, { ready: (t) => t.getByText('This drive is empty').waitFor() });
    await tab.getByRole('button', { name: 'Start from a template' }).click();
    const dialog = tab.getByRole('dialog', { name: 'New document' });
    await dialog.waitFor();
    const meeting = dialog.getByRole('button', { name: 'Meeting notes. Attendees, agenda, notes, decisions and action items.', exact: true });
    await meeting.waitFor();
    await dialog.getByRole('button', { name: 'Incident review. From Engineering', exact: true }).waitFor();
    await dialog.getByText('Save one of your own documents as a template to reuse it here.').waitFor();
    const posted = tab.waitForRequest((r: any) => new URL(r.url()).pathname === '/api/documents' && r.method() === 'POST');
    await meeting.click();
    const request = await posted;
    assert.deepEqual(request.postDataJSON(), { drive_id: 'd1', template: { builtin: 'meeting_notes' } });
    // The new document opens, and the gallery is gone.
    await tab.waitForFunction(() => window.location.pathname === '/d/new1');
    await tab.getByRole('dialog', { name: 'New document' }).waitFor({ state: 'detached' });
    await tab.close();
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish2 P8 (visual review, ui-V18-1280-light.png): the gallery sat right of centre (x 497–1255 at 1280) and
// a lone Blank card sat in the 3-column grid. Now the dialog is centred on a desktop (full screen on a phone, as before)
// and "Start blank" is one full-width row of its own.
test('Drive page (polish2 P8): the New document gallery is centred at 1280 and full screen at 390; Start blank is a full-width row', async () => {
  const browser = await launch();
  try {
    for (const width of [1280, 390]) {
      const { tab } = await open(browser, still('full'), { width, height: 844, touch: width === 390 });
      await tab.getByRole('button', { name: 'More ways to start' }).click();
      const dialog = tab.getByRole('dialog', { name: 'New document' });
      await dialog.waitFor();
      const meeting = dialog.getByRole('button', { name: 'Meeting notes. Attendees, agenda, notes, decisions and action items.', exact: true });
      await meeting.waitFor();
      const box = (await dialog.boundingBox())!;
      if (width === 1280) {
        assert.ok(Math.abs((box.x + box.width / 2) - 640) <= 1, `centred (${JSON.stringify(box)})`);
        assert.ok(Math.abs((box.y + box.height / 2) - 422) <= 1, `centred vertically (${JSON.stringify(box)})`);
      } else {
        assert.ok(box.x <= 0.5 && box.width >= 389.5, `full screen on a phone (${JSON.stringify(box)})`);
      }
      const blank = (await dialog.getByRole('button', { name: 'Blank document. An empty page.', exact: true }).boundingBox())!;
      const builtin = (await meeting.boundingBox())!;
      const grid = (await meeting.locator('..').boundingBox())!;
      assert.ok(Math.abs(blank.width - grid.width) <= 1, `${width}: the blank card spans the row (${blank.width} of ${grid.width})`);
      if (width === 1280) {
        assert.ok(blank.width > builtin.width * 2, `${width}: wider than a template card`);
        assert.ok(blank.height < builtin.height, `${width}: a row, not a tall card (${blank.height} vs ${builtin.height})`);
      }
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('Drive page (g): at 1280×800 the header and the table share one right edge', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('full'), { width: 1280, height: 800 });
    const header = await tab.locator('header').first().boundingBox();
    // 170: the table sits in a floating card, so the card's edge is the one that lines up with the header.
    const table = await tab.locator('[data-drive-list]').boundingBox();
    assert.ok(header && table);
    assert.ok(Math.abs((header.x + header.width) - (table.x + table.width)) <= 1, `header ends at ${header.x + header.width}, table at ${table.x + table.width}`);
    assert.ok(header.width <= 1120, 'within the one content width');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (g2): at 768 the name has its own row, the buttons stay inside the window and rows show line 2', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('full'), { width: 768, height: 1024 });
    const at = await tab.evaluate(() => {
      const name = document.querySelector('header h1')!.getBoundingClientRect();
      const buttons = Array.from(document.querySelectorAll('header button')).map((el) => el.getBoundingClientRect());
      return {
        nameWidth: name.width, nameBottom: name.bottom, count: buttons.length,
        top: Math.min(...buttons.map((box) => box.top)), right: Math.max(...buttons.map((box) => box.right)),
      };
    });
    assert.ok(at.count >= 3, `${at.count} buttons`);
    assert.ok(at.nameWidth >= 300, `the name has ${at.nameWidth} px`);
    assert.ok(at.top >= at.nameBottom, `the buttons start at ${at.top}, the name ends at ${at.nameBottom}`);
    assert.ok(at.right <= 768, `the last button ends at ${at.right}`);
    const lineTwo = tab.locator('[data-row]', { has: tab.getByRole('link', { name: 'Launch spec' }) }).locator('[data-l2]');
    assert.equal(await lineTwo.isVisible(), true, 'line 2 shows');
    assert.match((await lineTwo.getAttribute('title')) ?? '', /\d.* · Ana Rao$/, 'the exact time is still there on hover');
    assert.equal(await tab.locator('[role="columnheader"]').first().isVisible(), false, 'the column headers hide');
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
    const sizes: Array<{ name: string; width: number; height: number }> = [];
    for (const target of await tab.locator('[role="treegrid"] [data-row], [role="treegrid"] button[aria-expanded], [role="treegrid"] button[aria-haspopup="menu"], header button').all()) {
      sizes.push({ name: (await target.getAttribute('aria-label')) ?? (await target.textContent()), ...(await tapSize(target)) });
    }
    assert.ok(sizes.length >= 8);
    for (const size of sizes) assert.ok(size.width >= 44 && size.height >= 44, `${size.name} is ${size.width}×${size.height}`);

    // DOCS-UI verify V20: a document's title link takes a tap anywhere in its row's height, not only on its
    // 20 px line of text; the row's expand and actions buttons still take their own taps.
    const hits = await tab.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[role="treegrid"] [data-row]'))
      .filter((row) => row.querySelector('a[data-open]'))
      .map((row) => {
        // A row below the fold takes no tap at all: measure it where it can be tapped.
        row.scrollIntoView({ block: 'center' });
        const link = row.querySelector<HTMLAnchorElement>('a[data-open]')!;
        const rowBox = row.getBoundingClientRect();
        const linkBox = link.getBoundingClientRect();
        const x = linkBox.x + Math.min(10, linkBox.width / 2);
        // (No helper functions here: the bundler would name them with a helper the page doesn't have.)
        const [top, middle, bottom] = [rowBox.top + 1, rowBox.top + rowBox.height / 2, rowBox.bottom - 1]
          .map((y) => document.elementFromPoint(x, y)?.closest('a[data-open]') === link);
        const actions = row.querySelector<HTMLElement>('button[aria-haspopup="menu"]')!.getBoundingClientRect();
        const expand = row.querySelector<HTMLElement>('button[aria-expanded]')?.getBoundingClientRect();
        return {
          name: link.textContent,
          rowHeight: rowBox.height,
          top, middle, bottom,
          actionsOwnTap: document.elementFromPoint(actions.x + actions.width / 2, actions.y + actions.height / 2)?.closest('button[aria-haspopup="menu"]') != null,
          expandOwnTap: expand ? document.elementFromPoint(expand.x + expand.width / 2, expand.y + expand.height / 2)?.closest('button[aria-expanded]') != null : true,
        };
      }));
    assert.ok(hits.length >= 2, 'document rows measured');
    for (const hit of hits) {
      assert.ok(hit.rowHeight >= 44, `${hit.name}: row ${hit.rowHeight} px`);
      assert.ok(hit.top && hit.middle && hit.bottom, `${hit.name}: the link takes a tap across the row's height (${JSON.stringify(hit)})`);
      assert.ok(hit.actionsOwnTap && hit.expandOwnTap, `${hit.name}: the row's buttons keep their taps (${JSON.stringify(hit)})`);
    }
    await tab.close();

    // The empty drive's "New document" (the shared EmptyState action) is 44 px tall on touch.
    const empty = await open(browser, { ...still('edit'), tree: { folders: [], documents: [] } }, {
      width: 390, height: 844, touch: true, ready: (t) => t.getByText('This drive is empty').waitFor(),
    });
    const action = (await empty.tab.locator('button', { hasText: /^New document$/ }).boundingBox())!;
    const press = await tapSize(empty.tab.locator('button', { hasText: /^New document$/ }));
    assert.ok(press.width >= 44 && press.height >= 44, `the empty drive's New document is ${action.width}×${action.height}`);
    await empty.tab.close();
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish2 D5 (visual review, ui-V1-390-dark-all.png): at 390 px the header crushed the drive name to
// "Enginee…" and wrapped the access line to 3 lines beside the two action buttons. Now the name takes the row beside
// the icon, the access line and the role chip share the next line at full width, and the actions form a row below
// them. At 1280 px the header is as before: the access line under the name, the actions on the name's row.
test('Drive page (polish2 D5): at 390 px the drive name is whole, the access line and role chip share one line, the actions sit below; 1280 unchanged', async () => {
  const browser = await launch();
  try {
    const mode: Mode = { ...still('full'), shared: { name: 'Engineering', defaultRole: 'edit', orgName: 'CP1 Workspace' } };
    for (const theme of ['dark'] as const) {
      const { tab } = await open(browser, mode, { width: 390, height: 844, touch: true });
      const heading = tab.getByRole('heading', { level: 1, name: 'Engineering' });
      assert.equal(await heading.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth), true, `${theme}: the name is whole, not "Enginee…"`);
      const title = (await heading.boundingBox())!;
      const access = (await tab.locator('[data-access-line]').boundingBox())!;
      const chip = (await tab.locator('[data-role-badge]').boundingBox())!;
      assert.equal(await tab.locator('[data-access-line]').innerText(), 'Everyone in CP1 Workspace · Can edit');
      assert.ok(access.height < 26, `the access line is one line (${access.height} px)`);
      assert.ok(Math.abs((access.y + access.height / 2) - (chip.y + chip.height / 2)) <= 4 && chip.x >= access.x + access.width,
        `the chip is beside the access line (${JSON.stringify({ access, chip })})`);
      assert.ok(access.y >= title.y + title.height, 'the access line is below the name');
      assert.ok(access.x < title.x, 'the access line starts at the content edge, under the icon');
      for (const name of ['New folder', 'New document']) {
        const box = (await tab.getByRole('button', { name, exact: true }).boundingBox())!;
        assert.ok(box.y >= chip.y + chip.height, `${name} is below the access line (${JSON.stringify(box)})`);
        const size = await tapSize(tab.getByRole('button', { name, exact: true }));
        assert.ok(box.x >= 0 && box.x + box.width <= 390 && size.height >= 44, `${name} is on screen and takes 44 px`);
      }
      assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= 390), 'no sideways scroll');
      await tab.close();

      const wide = (await open(browser, mode, { width: 1280, height: 800 })).tab;
      const wideTitle = (await wide.getByRole('heading', { level: 1, name: 'Engineering' }).boundingBox())!;
      const wideAccess = (await wide.locator('[data-access-line]').boundingBox())!;
      const folder = (await wide.getByRole('button', { name: 'New folder', exact: true }).boundingBox())!;
      assert.ok(Math.abs(wideAccess.x - wideTitle.x) <= 1, 'desktop: the access line sits under the name');
      assert.ok(folder.y < wideAccess.y, 'desktop: the actions are on the name\'s row');
      assert.ok(folder.x > wideTitle.x + wideTitle.width, 'desktop: the actions are right of the name');
      await wide.close();
    }
  } finally {
    await browser.close();
  }
});

test('Drive page (170): with every action offered, the row of actions stays on the screen at 390 and at 360', async () => {
  const browser = await launch();
  try {
    const mode: Mode = { ...still('full'), importAndSheets: true, files: { rows: [], stars: new Set() } };
    for (const width of [390, 360]) {
      const { tab } = await open(browser, mode, { width, height: 844, touch: true });
      for (const name of ['New folder', 'Upload files', 'Import documents', 'New spreadsheet', 'New document', 'More ways to start']) {
        const button = tab.getByRole('button', { name, exact: true });
        await button.waitFor();
        const box = (await button.boundingBox())!;
        const size = await tapSize(button);
        assert.ok(box.x >= 0 && box.x + box.width <= width && size.height >= 44, `${width}: ${name} is on screen and takes 44 px (${JSON.stringify(box)})`);
      }
      const tops: number[] = [];
      for (const name of ['New folder', 'Upload files', 'Import documents', 'New spreadsheet', 'New document', 'More ways to start']) tops.push((await tab.getByRole('button', { name, exact: true }).boundingBox())!.y);
      assert.ok(Math.max(...tops) - Math.min(...tops) <= 1, `${width}: the actions are one row (${tops.join(', ')})`);
      assert.ok(await tab.evaluate((w: number) => document.documentElement.scrollWidth <= w, width), `${width}: no sideways scroll`);
      await tab.close();
    }
    // A laptop: one button form for the whole row, so every button is as tall and as high as the next.
    const { tab } = await open(browser, mode, { width: 1280, height: 800 });
    const boxes: Array<{ y: number; height: number }> = [];
    for (const name of ['New folder', 'Upload files', 'Import documents', 'New spreadsheet', 'New document', 'More ways to start']) {
      const button = tab.getByRole('button', { name, exact: true });
      await button.waitFor();
      boxes.push((await button.boundingBox())!);
    }
    for (const box of boxes) assert.ok(Math.abs(box.height - boxes[0]!.height) <= 0.5 && Math.abs(box.y - boxes[0]!.y) <= 0.5, JSON.stringify(boxes));
    await tab.close();
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish2 P4 (visual review, ui-V1-1280-dark-all.png): every row's icon sat after an empty ~40 px slot. The slot
// is where an expandable row's chevron goes. Fix round 1 (review M2): a root leaf never keeps it, even beside an
// expandable folder; only nested rows are indented.
// DOCS-UI polish3 P17 (visual review 2, ui-V21-recheck2-1280-dark-drive.png): folder rows lacked Last edited and Edited
// by, so they read as a different table. A folder shows its newest edit and editor where they exist, and "—" where
// they don't. (No folder actions exist, so a folder has no ⋯ menu.) On a phone a long drive name gets two lines.
type CellText = { name: string; edited: string; by: string };
test('Drive page (polish3 P17): folder rows fill Last edited and Edited by, with "—" where there is nothing; a long drive name gets two lines on a phone', async () => {
  const browser = await launch();
  try {
    const tree = { folders: [...TREE.folders, { id: 'f-archive', parent_folder_id: null, name: 'Archive', position: 1 }], documents: TREE.documents };
    const { tab } = await open(browser, { ...still('full'), tree }, {
      // The tree renders before the people lookup fills in editor names for both documents and folders.
      ready: (t) => t.locator('[data-row]', { has: t.getByRole('link', { name: 'Launch spec', exact: true }) })
        .locator('[data-col="edited-by"]').getByText('Ana Rao', { exact: true }).waitFor(),
    });
    const cells: CellText[] = await tab.evaluate((): CellText[] => Array.from(document.querySelectorAll<HTMLElement>('[role="treegrid"] [data-row]')).map((row): CellText => ({
      name: row.querySelector('[title]')?.getAttribute('title') ?? '',
      edited: (row.querySelector('[data-col="last-edited"]')?.textContent ?? '').trim(),
      by: (row.querySelector('[data-col="edited-by"]')?.textContent ?? '').trim(),
    })));
    const row = (name: string) => cells.find((c) => c.name === name)!;
    assert.ok(row('Specs').edited !== '' && row('Specs').edited !== '—', `a folder shows its newest edit (${JSON.stringify(row('Specs'))})`);
    // The cell holds the editor's avatar (its initial) and name.
    assert.match(row('Specs').by, /Viewer$/, 'and who made it');
    assert.deepEqual([row('Archive').edited, row('Archive').by], ['—', '—'], 'an empty folder shows "—"');
    assert.match(row('Launch spec').by, /Ana Rao$/, 'document rows are unchanged');
    await tab.close();

    const long = 'Engineering architecture reviews';
    for (const phone of [true, false]) {
      const { tab: page } = await open(browser, { ...still('full'), shared: { name: long, defaultRole: 'edit', orgName: 'CP1 Workspace' } },
        phone ? { width: 390, height: 844, touch: true } : {});
      const heading = page.getByRole('heading', { level: 1, name: long });
      await heading.waitFor();
      const look: { lines: number; cut: boolean } = await heading.evaluate((el: HTMLElement) => {
        const lineHeight = Number.parseFloat(window.getComputedStyle(el).lineHeight);
        return { lines: Math.round(el.getBoundingClientRect().height / lineHeight), cut: el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1 };
      });
      if (phone) assert.deepEqual(look, { lines: 2, cut: false }, `390: the long name shows whole on two lines (${JSON.stringify(look)})`);
      else assert.equal(look.lines, 1, '1280: one line');
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test('Drive page (polish2 P4, r1 M2): root leaves start at the row\'s edge, with or without an expandable folder; only nested rows indent', async () => {
  const browser = await launch();
  try {
    const iconOffsets = (tab: any) => tab.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[role="treegrid"] [data-row]'))
      .map((row) => ({
        name: row.querySelector('[title]')?.getAttribute('title'),
        offset: row.querySelector<HTMLElement>('[data-row-icon]')!.getBoundingClientRect().x - row.getBoundingClientRect().x,
      })));
    const flat = { folders: [], documents: TREE.documents.filter((d) => d.folder_id === null) };
    for (const width of [1280, 390]) {
      const { tab } = await open(browser, { ...still('full'), tree: flat }, { width, height: 844, touch: width === 390 });
      const offsets = await iconOffsets(tab);
      assert.ok(offsets.length === 3, JSON.stringify(offsets));
      for (const row of offsets) assert.ok(row.offset <= 8, `${width}: ${row.name}'s icon is ${row.offset} px in`);
      await tab.close();
    }
    // Fix round 1 (review M2): in the default tree, Specs (an expanded folder) has its chevron, but the root documents
    // beside it keep no empty slot: their icons start at the row's edge. Only the nested row is indented.
    for (const width of [1280, 390]) {
      const { tab } = await open(browser, still('full'), { width, height: 844, touch: width === 390 });
      const offsets = await iconOffsets(tab);
      const specs = offsets.find((row: { name: string }) => row.name === 'Specs')!;
      const nested = offsets.find((row: { name: string }) => row.name === 'Retry policy')!;
      for (const name of ['Launch spec', 'Budget', 'Agenda']) {
        const leaf = offsets.find((row: { name: string }) => row.name === name)!;
        assert.ok(leaf.offset <= 8, `${width}: ${name} (a root leaf) has no empty slot (${JSON.stringify(offsets)})`);
      }
      assert.ok(specs.offset > 8, `${width}: the folder's icon follows its chevron`);
      assert.ok(nested.offset > specs.offset, `${width}: the nested row keeps its indent`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});
test('Drive page (DOCS-UI verify V20): at 1280 px a document row takes clicks only on its title, as before', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('full'));
    const row = tab.locator('[data-row]', { has: tab.getByRole('link', { name: 'Launch spec' }) });
    const off = await row.evaluate((el: HTMLElement) => {
      const box = el.getBoundingClientRect();
      // The Last edited cell is not part of the link on a desktop pointer.
      const cell = el.querySelector<HTMLElement>('[data-col="last-edited"]')!.getBoundingClientRect();
      return document.elementFromPoint(cell.x + cell.width / 2, box.y + box.height / 2)?.closest('a[data-open]') ?? null;
    });
    assert.equal(off, null);
    await tab.close();
  } finally {
    await browser.close();
  }
});

/** The admin path: the drive refuses the caller (403), who is a workspace admin, and its members answer admin_path. */
const ADMIN_NOTE = 'You are managing this drive as a workspace admin. You can change who has access, but you can\'t open it until you are a member.';

test('Drive page (U9b a): only full access, or an admin on the admin path, sees the Members tab, its add row and the members request', async () => {
  const browser = await launch();
  try {
    const full = await open(browser, still('full'));
    await openTab(full.tab, 'Members');
    await full.tab.getByRole('heading', { name: 'Members' }).waitFor();
    await full.tab.getByRole('combobox', { name: 'Add people or chats' }).waitFor();
    await full.tab.getByRole('button', { name: 'Role for the new member' }).waitFor();
    assert.equal(await full.tab.getByRole('button', { name: 'Add', exact: true }).isDisabled(), true, 'nothing picked yet');
    assert.equal(await full.tab.getByText(ADMIN_NOTE).count(), 0, 'no admin note for a member with full access');
    assert.equal(await full.tab.locator('select').count(), 0, 'no native select');
    await full.tab.close();

    const editor = await open(browser, still('edit'));
    await editor.tab.getByRole('tab', { name: /^Trash\s*1$/ }).waitFor();
    await editor.tab.waitForTimeout(300);
    assert.equal(await editor.tab.getByRole('tab', { name: /^Members/ }).count(), 0, 'no Members tab for can edit');
    assert.equal(await editor.tab.getByRole('combobox', { name: 'Add people or chats' }).count(), 0, 'no add row');
    assert.deepEqual(editor.requests.filter((p) => p === '/api/drives/d1/members'), [], 'and no members request');
    await editor.tab.close();

    const admin = await open(browser, { ...still('edit'), userRole: 'admin', adminPath: () => true, members: () => [MEMBERS[1]] }, {
      ready: (t) => t.getByRole('heading', { name: 'Members' }).waitFor(),
    });
    await admin.tab.getByText(ADMIN_NOTE).waitFor();
    await admin.tab.getByText('You can\'t open this drive\'s documents. As a workspace admin you can manage who has access.').waitFor();
    assert.equal(await admin.tab.getByRole('tab').count(), 1, 'only the Members tab');
    assert.equal(await admin.tab.getByRole('tab', { name: /^Members/ }).getAttribute('aria-selected'), 'true');
    assert.equal(await admin.tab.getByRole('treegrid').count(), 0, 'no documents');
    assert.deepEqual(admin.requests.filter((p) => p === '/api/drives/d1/trash'), [], 'no trash request');
    await admin.tab.close();

    const outside = await open(browser, {
      ...still('view'), userRole: 'admin', gone: () => true,
      extraDrives: [listed({ id: 'other', name: 'Local drive', kind: 'private', role: null, admin_listed: true })],
    }, { search: '?tab=members', ready: (t) => t.getByText('Ask someone with full access to add you.').waitFor() });
    assert.equal(await outside.tab.getByText(/As a workspace admin/).count(), 0);
    assert.equal(await outside.tab.getByRole('tab', { name: /^Members/ }).count(), 0);
    assert.ok(!outside.requests.includes('/api/drives/d1/members'), 'no members request for another workspace’s drive');
    await outside.tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (U9b b): an admin on the admin path adds themselves, and the drive re-reads to show its documents', async () => {
  const browser = await launch();
  try {
    let added = false;
    const { tab } = await open(browser, {
      ...still('edit'), userRole: 'admin', adminPath: () => !added, members: () => [MEMBERS[1]],
      onAdd: () => { added = true; return { status: 201, body: { member: {} } }; },
    }, { ready: (t) => t.getByRole('heading', { name: 'Members' }).waitFor() });
    await tab.getByText(ADMIN_NOTE).waitFor();
    // The picker offers the admin's own name (excludeSelf={false}, P7).
    await tab.getByRole('combobox', { name: 'Add people or chats' }).fill('View');
    await tab.getByRole('option', { name: /Viewer/ }).click();
    await chooseRole(tab, 'Role for the new member', 'Can edit');
    const posted = tab.waitForRequest((r: any) => new URL(r.url()).pathname === '/api/drives/d1/members' && r.method() === 'POST');
    await tab.getByRole('button', { name: 'Add', exact: true }).click();
    assert.deepEqual((await posted).postDataJSON(), { principal_type: 'user', principal_id: 'viewer', role: 'edit' });
    // The drive now answers can edit: Documents appears with the tree, and Members goes.
    await tab.getByRole('link', { name: 'Launch spec' }).waitFor();
    assert.equal(await tab.getByRole('tab', { name: /^Documents/ }).getAttribute('aria-selected'), 'true');
    assert.equal(await tab.getByRole('tab', { name: /^Members/ }).count(), 0, 'can edit does not manage');
    assert.equal(await tab.getByText(ADMIN_NOTE).count(), 0);
    await tab.getByRole('tab', { name: /^Trash\s*1$/ }).waitFor();
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (U9b f): Restore posts, the document leaves Trash and shows in the tree', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('edit'));
    await openTab(tab, 'Trash');
    await tab.getByText('Old draft').waitFor();
    await tab.getByText('You can restore deleted documents from Trash for 30 days.').waitFor();
    assert.match(await tab.locator('section[aria-label="Trash"] li').first().innerText(), /Deleted /);
    const posted = tab.waitForRequest((r: any) => new URL(r.url()).pathname === '/api/documents/old1/restore' && r.method() === 'POST');
    await tab.getByRole('button', { name: /^Restore/ }).click();
    await posted;
    await tab.getByText('Trash is empty.').waitFor();
    assert.equal(await tab.getByText('Old draft').count(), 0, 'gone from Trash');
    await tab.getByRole('tab', { name: /^Trash\s*0$/ }).waitFor();
    await openTab(tab, 'Documents');
    await tab.getByRole('link', { name: 'Old draft' }).waitFor();
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (U9b g): Move… from the row menu moves the document to another drive and it leaves this tree', async () => {
  const browser = await launch();
  try {
    const archive = {
      id: 'd2', name: 'Archive', icon: null, kind: 'open', system_key: null, role: 'edit', default_role: 'edit', frozen: false,
      pinned: false, admin_listed: false, is_member: true, is_mine: false, owner_name: null,
    };
    const { tab } = await open(browser, { ...still('edit'), extraDrives: [archive] });
    await tab.getByRole('button', { name: 'Actions for Budget' }).click();
    await tab.getByRole('menuitem', { name: 'Move…' }).click();
    const dialog = tab.getByRole('dialog', { name: 'Move document' });
    await dialog.waitFor();
    await dialog.getByRole('button', { name: 'Place: Top of the drive' }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false, 'unchanged Move is disabled');
    // The move dialog's Drive picker is a MenuSelect (DOCS-UI U13): open it and choose Archive.
    await dialog.getByRole('button', picker('Drive')).click();
    await tab.getByRole('menuitemradio', { name: 'Archive' }).click();
    await dialog.getByRole('button', { name: 'Place: Top of the drive' }).waitFor();
    const posted = tab.waitForRequest((r: any) => new URL(r.url()).pathname === '/api/documents/doc2/move' && r.method() === 'POST');
    await dialog.getByRole('button', { name: 'Move', exact: true }).click();
    assert.deepEqual((await posted).postDataJSON(), { drive_id: 'd2', folder_id: null, parent_document_id: null });
    await dialog.waitFor({ state: 'detached' });
    await tab.getByRole('link', { name: 'Budget' }).waitFor({ state: 'detached' });
    await tab.getByRole('link', { name: 'Launch spec' }).waitFor();
    assert.equal(await tab.getByText('Its links for people outside work again.').count(), 0);
    await tab.close();

    // A real move that makes its links outside work again says so.
    const back = await open(browser, { ...still('edit'), extraDrives: [archive], linksWorkAgain: true });
    await back.tab.getByRole('button', { name: 'Actions for Budget' }).click();
    await back.tab.getByRole('menuitem', { name: 'Move…' }).click();
    const backDialog = back.tab.getByRole('dialog', { name: 'Move document' });
    await backDialog.getByRole('button', { name: 'Place: Top of the drive' }).waitFor();
    assert.equal(await backDialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
    await backDialog.getByRole('button', picker('Drive')).click();
    await back.tab.getByRole('menuitemradio', { name: 'Archive' }).click();
    await backDialog.getByRole('button', { name: 'Place: Top of the drive' }).waitFor();
    const backPosted = back.tab.waitForRequest((r: any) => new URL(r.url()).pathname === '/api/documents/doc2/move' && r.method() === 'POST');
    await backDialog.getByRole('button', { name: 'Move', exact: true }).click();
    assert.deepEqual((await backPosted).postDataJSON(), { drive_id: 'd2', folder_id: null, parent_document_id: null });
    await back.tab.getByRole('status').filter({ hasText: 'Its links for people outside work again.' }).waitFor();
    await back.tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page: a file that could not be moved is said in the Move window, and is not there when the window opens again', async () => {
  const browser = await launch();
  try {
    const archive = {
      id: 'd2', name: 'Archive', icon: null, kind: 'open', system_key: null, role: 'edit', default_role: 'edit', frozen: false,
      pinned: false, admin_listed: false, is_member: true, is_mine: false, owner_name: null,
    };
    const { tab } = await open(browser, { ...still('edit'), extraDrives: [archive], onFilePatch: () => ({ status: 409, body: { error: 'That folder is in Trash.', code: 'CONFLICT' } }), files: { stars: new Set(), rows: [FILE_ROW] } });
    const move = async () => {
      await tab.getByRole('button', { name: 'Actions for Budget.xlsx' }).click();
      await tab.getByRole('menuitem', { name: 'Move…' }).click();
      await tab.getByRole('dialog').waitFor();
    };
    await move();
    await tab.getByRole('dialog').getByRole('button', picker('Drive')).click();
    await tab.getByRole('menuitemradio', { name: 'Archive' }).click();
    await tab.getByRole('dialog').getByRole('button', { name: 'Move', exact: true }).click();
    await tab.getByRole('dialog').getByRole('alert').filter({ hasText: 'That folder is in Trash.' }).waitFor();
    assert.equal(await tab.getByText('That folder is in Trash.').count(), 1, 'not a second time behind the window');
    await tab.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
    await tab.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(await tab.getByText('That folder is in Trash.').count(), 0);
    await move();
    assert.equal(await tab.getByText('That folder is in Trash.').count(), 0);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (U9b h): Delete from the row menu asks first, deletes, and Trash counts one more', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('edit'));
    await tab.getByRole('tab', { name: /^Trash\s*1$/ }).waitFor();
    await tab.getByRole('button', { name: 'Actions for Agenda' }).click();
    await tab.getByRole('menuitem', { name: 'Delete' }).click();
    const dialog = tab.getByRole('dialog', { name: 'Delete this document?' });
    await dialog.waitFor();
    await dialog.getByText('It moves to the drive’s trash with its sub-pages. Someone with edit access can restore it from there for 30 days.').waitFor();
    const deleted = tab.waitForRequest((r: any) => new URL(r.url()).pathname === '/api/documents/doc3' && r.method() === 'DELETE');
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await deleted;
    await tab.getByRole('link', { name: 'Agenda' }).waitFor({ state: 'detached' });
    await tab.getByRole('tab', { name: /^Trash\s*2$/ }).waitFor();
    assert.equal(await tab.getByRole('dialog').count(), 0, 'the dialog closed');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (U9b i): on My drive the owner\'s own row says "Owner", with no role picker and no Remove from drive', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, { ...still('full'), personal: true });
    await openTab(tab, 'Members');
    await tab.getByRole('heading', { name: 'Members' }).waitFor();
    const own = tab.locator('section[aria-label="Members"] li', { hasText: 'Viewer (you)' });
    await own.waitFor();
    assert.match(await own.innerText(), /Owner/);
    assert.equal(await own.getByRole('button').count(), 0, 'no controls on the owner row');
    assert.equal(await tab.getByRole('button', picker('Role for Viewer')).count(), 0, 'no role picker');
    assert.equal(await tab.getByRole('button', { name: /^Remove/ }).count(), 0, 'no separate Remove button anywhere');
    // Another member keeps the role picker, whose last item is Remove from drive.
    await tab.getByRole('button', picker('Role for Pat')).click();
    await tab.getByRole('menuitem', { name: 'Remove from drive' }).waitFor();
    await tab.keyboard.press('Escape');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page (U9b r1): a failed Trash re-read never leaves the cached titles or Restore on screen (403, 404, 500)', async () => {
  const browser = await launch();
  try {
    for (const status of [403, 404, 500]) {
      // The trash fails after the first read, while the drive itself still says can edit.
      let failing = false;
      // Polish (U9b review): SWR's default first retry comes 5 s or more after a failure, later than any wait
      // here would see. In this tab a failed read is retried after 100 or 200 ms, and only once: the 500 below
      // shows that retry is seen within the wait, so the refusals' unchanged count means they aren't retried.
      const { tab, requests, events } = await open(browser, {
        ...still('edit'),
        trash: [
          { id: 'old1', title: 'Old draft', icon: null, deleted_at: '2026-11-25T00:00:00Z' },
          { id: 'old2', title: 'Spare notes', icon: null, deleted_at: '2026-11-24T00:00:00Z' },
        ],
        trashStatus: () => (failing ? status : 200),
      }, { swr: { errorRetryInterval: 100, errorRetryCount: 1 } });
      const trashReads = () => requests.filter((p) => p === '/api/drives/d1/trash').length;
      await openTab(tab, 'Trash');
      await tab.getByText('Spare notes').waitFor();
      failing = true;
      const readsBefore = trashReads();
      // Restoring one re-reads the trash, which now fails: the other row was cached.
      await tab.getByRole('button', { name: 'Restore Old draft' }).click();
      await tab.getByText('Couldn\'t load the trash.').waitFor();
      assert.equal(await tab.getByText('Spare notes').count(), 0, `${status}: no cached title`);
      assert.equal(await tab.getByRole('button', { name: /^Restore/ }).count(), 0, `${status}: no Restore`);
      assert.equal(await tab.getByRole('tab', { name: /^Trash$/ }).count(), 1, `${status}: no cached count on the tab`);
      await tab.getByRole('button', { name: 'Try again' }).waitFor();
      if (status === 500) {
        // The control: a plain failure is retried by itself within the wait (the Restore's re-read, then one retry).
        await waitUntil(() => trashReads() >= readsBefore + 2, `${status}: the failure is retried`);
        await tab.waitForTimeout(500);
        assert.equal(trashReads(), readsBefore + 2, `${status}: one retry only (errorRetryCount 1)`);
        await tab.getByRole('button', { name: 'Try again' }).waitFor();
        // Try again reads the trash again and the rows come back.
        failing = false;
        await tab.getByRole('button', { name: 'Try again' }).click();
        await tab.getByText('Spare notes').waitFor();
        await tab.getByRole('button', { name: 'Restore Spare notes' }).waitFor();
      } else {
        // A refusal is not retried by itself (well past the 100–200 ms the 500's retry takes); the drive is re-read instead.
        await tab.waitForTimeout(1500);
        assert.equal(trashReads(), readsBefore + 1, `${status}: the refusal is not retried (only the Restore's re-read)`);
        const refusedAt = events.lastIndexOf(`${status} /api/drives/d1/trash`);
        assert.ok(refusedAt >= 0, `${status}: the trash read was refused`);
        assert.ok(events.slice(refusedAt + 1).includes('GET /api/drives/d1'), `${status}: the drive is read again after the refusal`);
        assert.equal(await tab.getByText('Spare notes').count(), 0, `${status}: still no cached title`);
      }
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

// ---------------------------------------------------------------------------
// The /drive page (plan U10, design 3.1), a second page harness: the real
// app/(app)/drive/page.tsx in the real AuthProvider, with the navigable
// next/navigation stub, U1's appStyles and appHtml({ theme: 'dark' }).
// "Drives without a manager" is no longer a section here: owners and admins
// see a callout only when the count is at least 1 (the list is in Settings →
// Drives), and members and guests never request /api/drives/without-manager.

/** Drive Home's pages: /drive, /drive/favorites and /drive/shared. */
type HomePage = 'index' | 'favorites' | 'shared';
const HOME_PAGE_FILES: Record<HomePage, string> = {
  index: 'src/app/(app)/drive/page.tsx', favorites: 'src/app/(app)/drive/favorites/page.tsx', shared: 'src/app/(app)/drive/shared/page.tsx',
};
const indexBundled = new Map<HomePage, { js: string; css: string }>();
async function indexBundle(which: HomePage = 'index'): Promise<{ js: string; css: string }> {
  const done = indexBundled.get(which);
  if (done) return done;
  const page = path.join(web, HOME_PAGE_FILES[which]);
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import DrivesPage from ${JSON.stringify(page)};
import { AuthProvider } from ${JSON.stringify(auth)};
window.__deftTestParams = {};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(DrivesPage)));`,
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
        // New drive's dialog routes with useRouter: the navigable stub, not a one-line one.
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const css = await appStyles(['src/app/(app)/drive', 'src/components/drive', 'src/components/page-header.tsx', 'src/components/empty-state.tsx']);
  const made = { js: result.outputFiles[0].text as string, css };
  indexBundled.set(which, made);
  return made;
}

const listed = (over: Record<string, unknown>) => ({
  id: 'x', name: 'X', icon: null, kind: 'private', system_key: null, role: 'full', default_role: null, frozen: false, pinned: false,
  admin_listed: false, is_member: false, is_mine: false, owner_name: null, ...over,
});
const INDEX_DRIVES = [
  listed({ id: 'mine', name: 'My drive', kind: 'personal', is_mine: true, is_member: true }),
  listed({ id: 'eng', name: 'Engineering with a long name that has to truncate at phone width', kind: 'private', role: 'edit', is_member: true }),
  listed({ id: 'ws', name: 'Workspace', kind: 'open', system_key: 'workspace', role: 'edit', default_role: 'edit' }),
];
const UNMANAGED = [
  { id: 'u1', name: 'Old project', icon: null, member_count: 2, created_at: '2026-11-26T00:00:00Z' },
  { id: 'u2', name: 'Hiring', icon: null, member_count: 1, created_at: '2026-11-26T00:00:00Z' },
];

/** Drive Home's lists (empty when not given); `files` turns files in drives on. A star or unstar changes them as the server would. */
type HomeLists = {
  files?: boolean;
  /** The documents favourites GET's status (200 when not given). */
  favoritesStatus?: number;
  favoriteDocuments?: Array<Record<string, unknown>>; favoriteFiles?: Array<Record<string, unknown>>;
  recentDocuments?: Array<Record<string, unknown>>; recentFiles?: Array<Record<string, unknown>>;
  /** GET /api/documents/shared. */
  sharedDocuments?: Array<Record<string, unknown>>;
  /** The files favourites GET's status (200 when not given). */
  favoriteFilesStatus?: number;
  /** Star writes refused with a 403, as "kind:id". */
  refuse?: string[];
};
type IndexOptions = {
  userRole: 'owner' | 'admin' | 'member' | 'guest'; unmanaged?: number; width?: number; height?: number; touch?: boolean; home?: HomeLists;
  /** The page to open (/drive when not given) and what shows once it is up ("Your drives" on /drive). */
  page?: HomePage; ready?: (tab: any) => Promise<unknown>;
};
const homeDoc = (over: Record<string, unknown>) => ({
  id: 'x', title: 'X', icon: null, drive_id: 'eng', folder_id: null, parent_document_id: null, last_edited_at: null,
  updated_at: '2026-12-01T00:00:00.000Z', ...over,
});
const homeFile = (over: Record<string, unknown>) => ({
  id: 'f', drive_id: 'eng', folder_id: null, name: 'f.pdf', size_bytes: 10, mime_type: 'application/pdf', kind: 'pdf', version_count: 1,
  preview: 'none', download_only: false, created_by: null, created_at: '2026-12-01T00:00:00.000Z', updated_by: null,
  updated_at: '2026-12-01T00:00:00.000Z', ...over,
});

async function openIndex(browser: any, options: IndexOptions) {
  const page = options.page ?? 'index';
  const pagePath = page === 'index' ? '/drive' : `/drive/${page}`;
  const { js, css } = await indexBundle(page);
  const tab = await browser.newPage({ reducedMotion: 'reduce',
    viewport: { width: options.width ?? 1280, height: options.height ?? 800 },
    ...(options.touch ? { hasTouch: true, isMobile: true } : {}),
  });
  tab.setDefaultTimeout(6000);
  /** Requests counted in the route handler. */
  const counts = { withoutManager: 0, me: 0 };
  const home = options.home ?? {};
  const favoriteDocuments = home.favoriteDocuments ?? [];
  const favoriteFiles = home.favoriteFiles ?? [];
  /** Star writes, as "POST|DELETE kind:id". */
  const starWrites: string[] = [];
  /** Every API path asked for, from the first load. */
  const requests: string[] = [];
  /** While set, star writes (recorded first) and the documents favourites reads wait for these. */
  const gates: { write?: Promise<void>; read?: Promise<void> } = {};
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const send = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname.startsWith('/api/')) requests.push(url.pathname);
    if (url.pathname === pagePath) return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css }) });
    if (url.pathname === '/api/auth/me') {
      counts.me += 1;
      return send(200, { user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: options.userRole }, org: { id: 'org', name: 'Org', slug: 'org' } });
    }
    if (url.pathname === '/api/drives/without-manager') {
      counts.withoutManager += 1;
      return send(200, { drives: UNMANAGED.slice(0, options.unmanaged ?? 0) });
    }
    const method = request.method();
    if (url.pathname === '/api/drives' && method === 'GET') return send(200, { drives: INDEX_DRIVES });
    if (url.pathname === '/api/members' && method === 'GET') return send(200, PEOPLE);
    if (url.pathname === '/api/spaces' && method === 'GET') return send(200, []);
    // Drive Home (files only while they are on: otherwise these are never asked for, and abort).
    if (url.pathname === '/api/drive-files/capabilities') return send(200, { files_enabled: home.files === true, max_file_bytes: 1e8 });
    if (url.pathname === '/api/documents/shared' && method === 'GET') return send(200, { documents: home.sharedDocuments ?? [] });
    if (url.pathname === '/api/documents/favorites' && method === 'GET') {
      if (gates.read) await gates.read;
      if ((home.favoritesStatus ?? 200) !== 200) return send(home.favoritesStatus!, { error: 'down', code: 'INTERNAL' });
      return send(200, { documents: favoriteDocuments });
    }
    if (url.pathname === '/api/documents/recent' && method === 'GET') return send(200, { documents: home.recentDocuments ?? [] });
    if (url.pathname === '/api/drive-files/favorites' && method === 'GET' && home.files) {
      if ((home.favoriteFilesStatus ?? 200) !== 200) return send(home.favoriteFilesStatus!, { error: 'down', code: 'INTERNAL' });
      return send(200, { files: favoriteFiles });
    }
    if (url.pathname === '/api/drive-files/recent' && method === 'GET' && home.files) return send(200, { files: home.recentFiles ?? [] });
    const star = /^\/api\/(documents|drive-files)\/([^/]+)\/favorite$/.exec(url.pathname);
    if (star && (method === 'POST' || method === 'DELETE')) {
      const document = star[1] === 'documents';
      const id = decodeURIComponent(star[2]);
      starWrites.push(`${method} ${document ? 'document' : 'file'}:${id}`);
      if (gates.write) await gates.write;
      if (home.refuse?.includes(`${document ? 'document' : 'file'}:${id}`)) {
        return send(403, { error: 'You can no longer open this.', code: 'FORBIDDEN' });
      }
      const list = document ? favoriteDocuments : favoriteFiles;
      const at = list.findIndex((row) => row.id === id);
      if (at >= 0) list.splice(at, 1);
      if (method === 'POST') {
        const source = (document ? home.recentDocuments : home.recentFiles)?.find((row) => row.id === id) ?? { id };
        list.push({ ...source, favorited_at: new Date().toISOString() });
      }
      return send(200, { ok: true });
    }
    return route.abort();
  });
  await tab.goto(`${ORIGIN}${pagePath}`);
  await tab.evaluate((access: string) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
  }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
  await tab.addScriptTag({ content: js });
  await (options.ready ? options.ready(tab) : tab.getByRole('region', { name: 'Your drives' }).waitFor());
  // The role is known once /api/auth/me has answered; give any request it sets off time to land before counting.
  const deadline = Date.now() + 6000;
  while (counts.me < 1 && Date.now() < deadline) await tab.waitForTimeout(50);
  await tab.waitForTimeout(400);
  return { tab, counts, starWrites, requests, gates };
}

/** A promise and the function that settles it. */
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

/** The names a Drive Home table lists, in order. */
const homeTitles = (tab: any, table: string) => tab.getByRole('table', { name: table }).locator('[data-home-open]').allInnerTexts();

test('Drives page (U10 a): an admin with no unmanaged drives sees no callout and no "Drives without a manager"', async () => {
  const browser = await launch();
  try {
    const { tab, counts } = await openIndex(browser, { userRole: 'admin', unmanaged: 0 });
    assert.equal(counts.withoutManager, 1, 'an admin asks once');
    assert.equal(await tab.getByText(/no manager/).count(), 0, 'no callout');
    assert.equal(await tab.getByText('Drives without a manager').count(), 0, 'no old section');
    assert.equal(await tab.getByText('Every private drive has a manager.').count(), 0, 'no old empty copy');
    assert.equal(await tab.getByRole('link', { name: 'Review in Settings' }).count(), 0);
    // The sections: My drive first in Your drives; the open drive not joined in Other drives.
    const yours = tab.getByRole('region', { name: 'Your drives' });
    // Polish3 P17: your access shows only when it is less than full, so My drive has no "You: Full access".
    assert.match(await yours.locator('[data-drive-card]').first().innerText(), /My drive[\s\S]*Personal[\s\S]*Members only/);
    assert.doesNotMatch(await yours.locator('[data-drive-card]').first().innerText(), /You: /);
    const other = tab.getByRole('region', { name: 'Other drives' });
    assert.match(await other.innerText(), /Workspace[\s\S]*Open[\s\S]*Everyone · Can edit[\s\S]*You: Can edit/);
    assert.equal(await other.locator('[data-drive-card]').first().getAttribute('href'), '/drive/ws');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive Home: a spreadsheet shows "Sheet" and the sheet icon in Recent and Favourites, under "All types" and "Documents"', async () => {
  const browser = await launch();
  try {
    const { tab } = await openIndex(browser, { userRole: 'member', home: {
      files: true,
      favoriteDocuments: [homeDoc({ id: 'budget', title: 'Budget', kind: 'spreadsheet', favorited_at: '2026-12-05T00:00:00.000Z' })],
      favoriteFiles: [],
      recentDocuments: [
        homeDoc({ id: 'budget', title: 'Budget', kind: 'spreadsheet', last_edited_at: '2026-12-07T10:00:00.000Z' }),
        homeDoc({ id: 'notes', title: 'Notes', kind: 'document', last_edited_at: '2026-12-07T09:00:00.000Z' }),
      ],
      recentFiles: [homeFile({ id: 'brief', name: 'brief.pdf', updated_at: '2026-12-07T08:00:00.000Z' })],
    } });
    const recent = tab.getByRole('table', { name: 'Recent' });
    await recent.locator('[data-home-open]').first().waitFor();
    // Each row: its title, its type label and the icon it shows (lucide's class names the icon).
    const rows = () => recent.locator('tbody tr').evaluateAll((trs: Element[]) => trs.map((tr) => {
      const open = tr.querySelector('[data-home-open]') as HTMLElement;
      const label = (open.nextElementSibling as HTMLElement | null)?.innerText.trim();
      const icon = tr.querySelector('svg')?.getAttribute('class') ?? '';
      return `${open.innerText}|${label}|${/file-spreadsheet/.test(icon) ? 'sheet-icon' : /file-text/.test(icon) ? 'doc-icon' : 'other-icon'}`;
    }));
    assert.deepEqual(await rows(), ['Budget|Sheet|sheet-icon', 'Notes|Doc|doc-icon', 'brief.pdf|PDF|other-icon']);
    // The Favourites card says "Sheet" too, with the sheet icon.
    const card = tab.getByRole('region', { name: 'Favourites' }).locator('[data-favorite-card][href="/d/budget"]');
    await card.waitFor();
    assert.match(await card.innerText(), /· Sheet$/);
    assert.match((await card.locator('svg').first().getAttribute('class')) ?? '', /file-spreadsheet/);
    // "Documents" keeps the spreadsheet with its label; "All types" brings everything back.
    await tab.getByRole('button', picker('Type')).click();
    await tab.getByRole('menuitemradio', { name: 'Documents' }).click();
    await tab.waitForFunction(() => document.querySelectorAll('table[aria-label="Recent"] [data-home-open]').length === 2);
    assert.deepEqual(await rows(), ['Budget|Sheet|sheet-icon', 'Notes|Doc|doc-icon']);
    await tab.getByRole('button', picker('Type')).click();
    await tab.getByRole('menuitemradio', { name: 'All types' }).click();
    await tab.waitForFunction(() => document.querySelectorAll('table[aria-label="Recent"] [data-home-open]').length === 3);
    assert.deepEqual(await rows(), ['Budget|Sheet|sheet-icon', 'Notes|Doc|doc-icon', 'brief.pdf|PDF|other-icon']);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive Home (a): Favourites merges starred documents and files, newest star first; Recent is newest edit first with its location', async () => {
  const browser = await launch();
  try {
    const { tab, starWrites } = await openIndex(browser, { userRole: 'member', home: {
      files: true,
      favoriteDocuments: [homeDoc({ id: 'roadmap', title: 'Roadmap', favorited_at: '2026-12-05T00:00:00.000Z' })],
      favoriteFiles: [homeFile({ id: 'brief', name: 'brief.pdf', favorited_at: '2026-12-06T00:00:00.000Z' })],
      recentDocuments: [
        homeDoc({ id: 'notes', title: 'Notes', last_edited_at: '2026-12-07T09:00:00.000Z' }),
        homeDoc({ id: 'shared', title: 'Shared plan', drive_id: 'elsewhere', last_edited_at: '2026-12-07T08:00:00.000Z' }),
      ],
      recentFiles: [homeFile({ id: 'sheet', name: 'sheet.csv', mime_type: 'text/csv', kind: 'csv', drive_id: 'mine', updated_at: '2026-12-07T10:00:00.000Z' })],
    } });
    const strip = tab.getByRole('region', { name: 'Favourites' });
    await strip.locator('[data-favorite-card]').first().waitFor();
    const cards = () => strip.locator('[data-favorite-card]').evaluateAll((els: Element[]) => els.map((el) => `${el.getAttribute('data-favorite-card')}:${el.getAttribute('href')}`));
    // The union of doc_favorites and drive_file_favorites, newest star first.
    assert.deepEqual(await cards(), ['file:/f/brief', 'document:/d/roadmap']);
    const recent = tab.getByRole('table', { name: 'Recent' });
    await recent.waitFor();
    const rows = () => recent.locator('[data-home-open]').allInnerTexts();
    assert.deepEqual(await rows(), ['sheet.csv', 'Notes', 'Shared plan']);
    const cells = await recent.locator('tbody tr').evaluateAll((trs: Element[]) => trs.map((tr) => (tr.children[1] as HTMLElement).innerText.trim()));
    assert.equal(cells[0], 'My drive');
    assert.match(cells[1], /^Engineering/);
    assert.equal(cells[2], 'Shared with you', 'a document from a drive the caller isn\'t in');
    // The type filter.
    await tab.getByRole('button', picker('Type')).click();
    await tab.getByRole('menuitemradio', { name: 'Documents' }).click();
    await tab.waitForFunction(() => document.querySelectorAll('table[aria-label="Recent"] [data-home-open]').length === 2);
    assert.deepEqual(await rows(), ['Notes', 'Shared plan']);
    // A star on a Recent row: posted, pressed, and first in Favourites after the re-read.
    const star = recent.getByRole('button', { name: 'Favourite Notes' });
    assert.equal(await star.getAttribute('aria-pressed'), 'false');
    await star.click();
    await tab.waitForFunction(() => document.querySelectorAll('[data-favorite-card]').length === 3);
    assert.deepEqual(starWrites, ['POST document:notes']);
    assert.equal(await star.getAttribute('aria-pressed'), 'true');
    assert.deepEqual((await cards())[0], 'document:/d/notes');
    // And off again from the strip.
    await strip.getByRole('button', { name: 'Favourite Notes' }).click();
    await tab.waitForFunction(() => document.querySelectorAll('[data-favorite-card]').length === 2);
    assert.deepEqual(starWrites, ['POST document:notes', 'DELETE document:notes']);
    assert.equal(await star.getAttribute('aria-pressed'), 'false');
    // A file stars through the files API, and shows in the strip as a file.
    await tab.getByRole('button', picker('Type')).click();
    await tab.getByRole('menuitemradio', { name: 'Files' }).click();
    await recent.getByRole('button', { name: 'Favourite sheet.csv' }).click();
    await strip.locator('[data-favorite-card="file"][href="/f/sheet"]').waitFor();
    assert.deepEqual(starWrites.slice(2), ['POST file:sheet']);
    await strip.getByRole('button', { name: 'Favourite sheet.csv' }).click();
    await tab.waitForFunction(() => !document.querySelector('[data-favorite-card][href="/f/sheet"]'));
    assert.deepEqual(starWrites.slice(2), ['POST file:sheet', 'DELETE file:sheet']);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive Home (c): a double click sends one star; while the stars can’t be read every star waits', async () => {
  const browser = await launch();
  try {
    const recentDocuments = [homeDoc({ id: 'notes', title: 'Notes', last_edited_at: '2026-12-07T09:00:00.000Z' })];
    const { tab, starWrites, requests, gates } = await openIndex(browser, { userRole: 'member', home: { recentDocuments } });
    const star = tab.getByRole('table', { name: 'Recent' }).getByRole('button', { name: 'Favourite Notes' });
    // The write is held: more clicks send nothing more.
    const write = deferred();
    gates.write = write.promise;
    await star.click();
    await waitUntil(() => starWrites.length === 1, 'the first click writes');
    // Playwright waits for an aria-disabled button to be enabled; force sends the click anyway, as a person would.
    await star.click({ force: true });
    await star.click({ force: true });
    await tab.waitForTimeout(200);
    assert.deepEqual(starWrites, ['POST document:notes'], 'clicks while the write is out send nothing');
    assert.equal(await star.getAttribute('aria-pressed'), 'true', 'the star shows the change at once');
    assert.equal(await star.getAttribute('aria-disabled'), 'true');
    // The write answers but the re-read is held: still busy, still one write.
    const read = deferred();
    gates.read = read.promise;
    const readsBefore = requests.filter((p) => p === '/api/documents/favorites').length;
    gates.write = undefined;
    write.release();
    await waitUntil(() => requests.filter((p) => p === '/api/documents/favorites').length > readsBefore, 'the re-read starts');
    await star.click({ force: true });
    await tab.waitForTimeout(200);
    assert.deepEqual(starWrites, ['POST document:notes'], 'a click during the re-read sends nothing');
    // The re-read answers: the star is free, and the next click unstars.
    gates.read = undefined;
    read.release();
    await tab.waitForFunction(() => document.querySelectorAll('[data-favorite-card]').length === 1);
    await tab.waitForFunction(() => !document.querySelector('table[aria-label="Recent"] [data-star]')?.hasAttribute('aria-disabled'));
    await star.click();
    await tab.waitForFunction(() => document.querySelectorAll('[data-favorite-card]').length === 0);
    assert.deepEqual(starWrites, ['POST document:notes', 'DELETE document:notes']);
    await tab.close();

    // Two clicks in one task, from Recent and from the strip, before React renders the first as busy: the hook's own
    // guard sends one write. The guard is per item: another item writes while the first is held.
    const both = await openIndex(browser, { userRole: 'member', home: {
      favoriteDocuments: [homeDoc({ id: 'notes', title: 'Notes', last_edited_at: '2026-12-07T09:00:00.000Z', favorited_at: '2026-12-06T00:00:00.000Z' })],
      recentDocuments: [...recentDocuments, homeDoc({ id: 'plan', title: 'Plan', last_edited_at: '2026-12-07T08:00:00.000Z' })],
    } });
    await both.tab.locator('[data-favorite-card="document"]').waitFor();
    await both.tab.getByRole('table', { name: 'Recent' }).waitFor();
    const held = deferred();
    both.gates.write = held.promise;
    await both.tab.evaluate(() => {
      const fromRecent = document.querySelector('table[aria-label="Recent"] [aria-label="Favourite Notes"]') as HTMLButtonElement;
      const fromStrip = document.querySelector('section[aria-label="Favourites"] [aria-label="Favourite Notes"]') as HTMLButtonElement;
      fromRecent.click();
      fromStrip.click();
    });
    await waitUntil(() => both.starWrites.length === 1, 'one write');
    await both.tab.waitForTimeout(200);
    assert.deepEqual(both.starWrites, ['DELETE document:notes'], 'two clicks in one task send one write');
    await both.tab.getByRole('table', { name: 'Recent' }).getByRole('button', { name: 'Favourite Plan' }).click();
    await waitUntil(() => both.starWrites.length === 2, 'the other item writes');
    assert.deepEqual(both.starWrites, ['DELETE document:notes', 'POST document:plan'], 'another item isn’t held by the first');
    both.gates.write = undefined;
    held.release();
    await both.tab.waitForFunction(() => Array.from(document.querySelectorAll('[data-favorite-card]')).map((el) => el.getAttribute('href')).join() === '/d/plan');
    await both.tab.close();

    // The starred files can't be read: a file's star waits, while a document's (its list answered) works.
    const filesDown = await openIndex(browser, { userRole: 'member', home: {
      files: true, favoriteFilesStatus: 500, recentDocuments,
      recentFiles: [homeFile({ id: 'sheet', name: 'sheet.csv', mime_type: 'text/csv', kind: 'csv', drive_id: 'mine', updated_at: '2026-12-07T10:00:00.000Z' })],
    } });
    const recentDown = filesDown.tab.getByRole('table', { name: 'Recent' });
    await recentDown.waitFor();
    assert.equal(await recentDown.getByRole('button', { name: 'Favourite sheet.csv' }).isDisabled(), true, 'the file star waits');
    assert.equal(await recentDown.getByRole('button', { name: 'Favourite Notes' }).isDisabled(), false, 'the document star works');
    await filesDown.tab.getByText('Starred files couldn’t be loaded.').waitFor();
    assert.deepEqual(filesDown.starWrites, []);
    await filesDown.tab.close();

    const down = await openIndex(browser, { userRole: 'member', home: { recentDocuments, favoritesStatus: 500 } });
    await down.tab.getByText('Couldn’t load your favourites.').waitFor();
    const waiting = down.tab.getByRole('table', { name: 'Recent' }).getByRole('button', { name: 'Favourite Notes' });
    assert.equal(await waiting.isDisabled(), true, 'no star is offered as off when it may be on');
    assert.deepEqual(down.starWrites, []);
    await down.tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive Home (b): with files off it never asks for files, and empty lists say what will show', async () => {
  const browser = await launch();
  try {
    const { tab, requests } = await openIndex(browser, { userRole: 'member' });
    await tab.getByText('Star a document or file and it shows up here.').waitFor();
    await tab.getByText('Documents and files you open or change show up here.').waitFor();
    assert.equal(await tab.getByRole('button', picker('Type')).count(), 0, 'no type filter without files');
    // Both document lists answered and the capabilities said off; nothing else of the files API was asked for.
    for (const path of ['/api/documents/favorites', '/api/documents/recent', '/api/drive-files/capabilities']) assert.ok(requests.includes(path), path);
    assert.deepEqual(requests.filter((p) => p.startsWith('/api/drive-files') && p !== '/api/drive-files/capabilities'), []);
    await tab.close();

    // With a document in each list, the same.
    const seeded = await openIndex(browser, { userRole: 'member', home: {
      favoriteDocuments: [homeDoc({ id: 'roadmap', title: 'Roadmap', favorited_at: '2026-12-05T00:00:00.000Z' })],
      recentDocuments: [homeDoc({ id: 'notes', title: 'Notes', last_edited_at: '2026-12-07T09:00:00.000Z' })],
    } });
    await seeded.tab.getByRole('table', { name: 'Recent' }).waitFor();
    await seeded.tab.locator('[data-favorite-card="document"]').waitFor();
    assert.deepEqual(seeded.requests.filter((p) => p.startsWith('/api/drive-files') && p !== '/api/drive-files/capabilities'), []);
    await seeded.tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive Home (d): a refused star goes back, says why, and changes no list', async () => {
  const browser = await launch();
  try {
    const recentDocuments = [homeDoc({ id: 'notes', title: 'Notes', last_edited_at: '2026-12-07T09:00:00.000Z' })];
    const { tab, starWrites } = await openIndex(browser, { userRole: 'member', home: { recentDocuments, refuse: ['document:notes'] } });
    const recent = tab.getByRole('table', { name: 'Recent' });
    const star = recent.getByRole('button', { name: 'Favourite Notes' });
    await star.click();
    await tab.getByRole('region', { name: 'Recent' }).getByRole('status').filter({ hasText: /\S/ }).waitFor();
    assert.match(await tab.getByRole('region', { name: 'Recent' }).getByRole('status').innerText(), /no longer open|Could not add/);
    assert.deepEqual(starWrites, ['POST document:notes']);
    await tab.waitForFunction(() => document.querySelector('table[aria-label="Recent"] [data-star]')?.getAttribute('aria-pressed') === 'false');
    assert.equal(await tab.locator('[data-favorite-card]').count(), 0);
    await tab.getByText('Star a document or file and it shows up here.').waitFor();
    await tab.close();

    // The same for a file.
    const files = await openIndex(browser, { userRole: 'member', home: {
      files: true, refuse: ['file:sheet'],
      recentFiles: [homeFile({ id: 'sheet', name: 'sheet.csv', mime_type: 'text/csv', kind: 'csv', drive_id: 'mine', updated_at: '2026-12-07T10:00:00.000Z' })],
    } });
    await files.tab.getByRole('table', { name: 'Recent' }).getByRole('button', { name: 'Favourite sheet.csv' }).click();
    const status = files.tab.getByRole('region', { name: 'Recent' }).getByRole('status');
    await status.filter({ hasText: /\S/ }).waitFor();
    assert.match(await status.innerText(), /no longer open|Could not add/);
    assert.deepEqual(files.starWrites, ['POST file:sheet']);
    await files.tab.waitForFunction(() => document.querySelector('table[aria-label="Recent"] [data-star]')?.getAttribute('aria-pressed') === 'false');
    assert.equal(await files.tab.locator('[data-favorite-card]').count(), 0);
    await files.tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive Home (e): at 390×844 with touch the stars and the cards are 44×44 or more, and nothing scrolls sideways', async () => {
  const browser = await launch();
  try {
    const { tab } = await openIndex(browser, { userRole: 'member', width: 390, height: 844, touch: true, home: {
      favoriteDocuments: [homeDoc({ id: 'roadmap', title: 'Roadmap with a long name that has to truncate at phone width', favorited_at: '2026-12-05T00:00:00.000Z' })],
      recentDocuments: [homeDoc({ id: 'notes', title: 'Notes', last_edited_at: '2026-12-07T09:00:00.000Z' })],
    } });
    await tab.getByRole('table', { name: 'Recent' }).waitFor();
    await tab.locator('[data-favorite-card]').waitFor();
    const boxes = await tab.locator('[data-star], [data-favorite-card]').evaluateAll((els: Element[]) => els.map((el) => {
      const r = el.getBoundingClientRect();
      return { what: el.getAttribute('aria-label') ?? el.getAttribute('href'), width: r.width, height: r.height };
    }));
    assert.equal(boxes.length, 3, 'two stars and one card');
    for (const box of boxes) assert.ok(box.width >= 44 && box.height >= 44, JSON.stringify(box));
    assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    // Line 2 under each Recent name: where it is and when.
    assert.match(await tab.locator('table[aria-label="Recent"] [data-l2]').first().innerText(), /Engineering.* · /);
    await tab.close();
  } finally {
    await browser.close();
  }
});

// #710 gate (orchestrator 8 Dec): the Home list's name links carry deft-row-link, whose touch-only ::after fills the
// nearest positioned ancestor. On the file page that was the whole page (#708, 2e5490ee0). Here it must stay in its
// own row: every tap on a row's name reaches that row's link, its star takes its own tap, and nothing outside the
// table is covered.
test('Drive Home (g): at 390×844 with touch each Recent row takes its own tap, its star its own, and the row link covers nothing outside its row', async () => {
  const browser = await launch();
  try {
    const { tab, starWrites } = await openIndex(browser, { userRole: 'member', width: 390, height: 844, touch: true, home: {
      files: true,
      recentDocuments: [
        homeDoc({ id: 'notes', title: 'Notes', last_edited_at: '2026-12-07T09:00:00.000Z' }),
        homeDoc({ id: 'plan', title: 'Launch plan with a long name that has to truncate at phone width', last_edited_at: '2026-12-06T09:00:00.000Z' }),
      ],
      recentFiles: [homeFile({ id: 'brief', name: 'brief.pdf', updated_at: '2026-12-07T10:00:00.000Z' })],
    } });
    const table = tab.getByRole('table', { name: 'Recent' });
    await table.waitFor();
    await table.locator('[data-home-open]').nth(2).waitFor();
    const report = await table.evaluate((el: Element) => {
      // No named helper in here: tsx would wrap it in __name(), which the page doesn't have.
      const rows = [...el.querySelectorAll('tbody tr')].map((row) => {
        const box = row.getBoundingClientRect();
        const link = row.querySelector('a[data-home-open]')!;
        const star = row.querySelector('[data-star]')!;
        const starBox = star.getBoundingClientRect();
        const midY = box.y + box.height / 2;
        return {
          name: link.textContent?.trim() ?? '',
          height: box.height,
          // The name, the empty space after it and line 2 all open this row's own item.
          nameTap: document.elementFromPoint(box.x + 12, midY)?.closest('a[data-home-open]') === link,
          blankTap: document.elementFromPoint(starBox.x - 8, midY)?.closest('a[data-home-open]') === link,
          topEdge: document.elementFromPoint(box.x + box.width / 2, box.y + 2)?.closest('tr') === row,
          // The row's last pixel is its own link's: the hairline there takes no taps.
          bottomEdge: document.elementFromPoint(box.x + 12, box.bottom - 1)?.closest('a[data-home-open]') === link,
          bottomHit: String(document.elementFromPoint(box.x + 12, box.bottom - 1)?.outerHTML).slice(0, 160),
          starTap: document.elementFromPoint(starBox.x + starBox.width / 2, starBox.y + starBox.height / 2)?.closest('[data-star]') === star,
        };
      });
      const tableBox = el.getBoundingClientRect();
      // Just above and just below the table: no row link there.
      const above = document.elementFromPoint(tableBox.x + tableBox.width / 2, tableBox.y - 6)?.closest('a[data-home-open]') ?? null;
      const below = document.elementFromPoint(tableBox.x + tableBox.width / 2, tableBox.bottom + 6)?.closest('a[data-home-open]') ?? null;
      return { rows, above: above === null, below: below === null };
    });
    assert.equal(report.rows.length, 3, 'two documents and one file');
    for (const row of report.rows) {
      assert.ok(row.height >= 44, `${row.name}: the row is at least 44 px tall (${row.height})`);
      assert.ok(row.nameTap, `${row.name}: a tap on the name reaches its own link`);
      assert.ok(row.blankTap, `${row.name}: a tap in the row's empty space reaches its own link`);
      assert.ok(row.topEdge && row.bottomEdge, `${row.name}: the row's edges belong to the row (last pixel: ${row.bottomHit})`);
      assert.ok(row.starTap, `${row.name}: the star takes its own tap`);
    }
    assert.ok(report.above, 'nothing above the table is covered by a row link');
    assert.ok(report.below, 'nothing below the table is covered by a row link');

    // A real tap on the file's star stars it and stays on Drive Home.
    await table.getByRole('row').filter({ hasText: 'brief.pdf' }).locator('[data-star]').tap();
    const end = Date.now() + 6000;
    while (!starWrites.includes('POST file:brief') && Date.now() < end) await tab.waitForTimeout(50);
    assert.ok(starWrites.includes('POST file:brief'), `the star tap starred the file (${starWrites.join(', ')})`);
    assert.equal(new URL(tab.url()).pathname, '/drive', 'the star tap did not open the file');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive Home (f): /drive/favorites keeps the starred documents when the starred files fail; /drive/shared lists what is shared', async () => {
  const browser = await launch();
  try {
    const favorites = await openIndex(browser, {
      userRole: 'member', page: 'favorites', ready: (t: any) => t.getByRole('heading', { name: 'Favourites' }).waitFor(),
      home: { files: true, favoriteFilesStatus: 500, favoriteDocuments: [homeDoc({ id: 'roadmap', title: 'Roadmap', favorited_at: '2026-12-05T00:00:00.000Z' })] },
    });
    await favorites.tab.getByRole('table', { name: 'Favourites' }).waitFor();
    assert.deepEqual(await homeTitles(favorites.tab, 'Favourites'), ['Roadmap']);
    await favorites.tab.getByText('Starred files couldn’t be loaded.').waitFor();
    await favorites.tab.close();

    const shared = await openIndex(browser, {
      userRole: 'member', page: 'shared', ready: (t: any) => t.getByRole('heading', { name: 'Shared with me' }).waitFor(),
      home: {
        sharedDocuments: [homeDoc({ id: 'only', title: 'Shared only', drive_id: 'elsewhere', last_edited_at: '2026-12-07T09:00:00.000Z' })],
        recentDocuments: [homeDoc({ id: 'notes', title: 'Notes' })],
      },
    });
    await shared.tab.getByRole('table', { name: 'Shared with me' }).waitFor();
    assert.deepEqual(await homeTitles(shared.tab, 'Shared with me'), ['Shared only']);
    assert.equal(await shared.tab.getByRole('table', { name: 'Shared with me' }).locator('tbody tr td').nth(1).innerText(), 'Shared with you');
    assert.equal(await shared.tab.getByText(/documents edited last are listed/).count(), 0);
    await shared.tab.close();

    // As long as the API lets the list be: older ones can be missing, and the page says so.
    const full = Array.from({ length: 200 }, (_, n) => homeDoc({ id: `d${n}`, title: `Shared ${n}`, drive_id: 'elsewhere', favorited_at: '2026-12-07T09:00:00.000Z' }));
    for (const [page, heading, line] of [['shared', 'Shared with me', 'Only the 200 documents edited last are listed.'],
      ['favorites', 'Favourites', 'Only the last 200 documents and the last 200 files you starred are listed.']] as const) {
      const long = await openIndex(browser, {
        userRole: 'member', page, ready: (t: any) => t.getByRole('heading', { name: heading }).waitFor(), home: { sharedDocuments: full, favoriteDocuments: full },
      });
      await long.tab.getByText(line).waitFor();
      await long.tab.close();
    }

    const empty = await openIndex(browser, {
      userRole: 'member', page: 'shared', ready: (t: any) => t.getByRole('heading', { name: 'Shared with me' }).waitFor(),
    });
    await empty.tab.getByText('Nothing shared with you').waitFor();
    await empty.tab.close();
  } finally {
    await browser.close();
  }
});

test('Drives page (U10 b): an admin with 2 unmanaged drives sees the count and the link to Settings', async () => {
  const browser = await launch();
  try {
    const { tab, counts } = await openIndex(browser, { userRole: 'admin', unmanaged: 2 });
    await tab.getByText('2 private drives have no manager.').waitFor();
    assert.equal(await tab.getByRole('link', { name: 'Review in Settings' }).getAttribute('href'), '/settings/drives');
    assert.equal(counts.withoutManager, 1);
    // The list itself lives in Settings now: the drives are not named here.
    assert.equal(await tab.getByText('Old project').count(), 0);
    assert.equal(await tab.getByText('Hiring').count(), 0);
    await tab.close();
    const owner = await openIndex(browser, { userRole: 'owner', unmanaged: 1 });
    await owner.tab.getByText('1 private drive has no manager.').waitFor();
    await owner.tab.close();
  } finally {
    await browser.close();
  }
});

test('Drives page (U10 c): a member and a guest make zero requests to /api/drives/without-manager', async () => {
  const browser = await launch();
  try {
    for (const userRole of ['member', 'guest'] as const) {
      const { tab, counts } = await openIndex(browser, { userRole, unmanaged: 2 });
      assert.ok(counts.me >= 1, `${userRole}: signed in`);
      assert.equal(counts.withoutManager, 0, `${userRole}: no request`);
      assert.equal(await tab.getByText(/no manager/).count(), 0, `${userRole}: no callout`);
      assert.equal(await tab.getByRole('button', { name: 'New drive' }).count(), userRole === 'guest' ? 0 : 1, `${userRole}: New drive`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish3 P17 (visual review 2, ui-V20-recheck2-390-dark-driveindex.png): every drive tile repeated "You: Full
// access". A tile shows your access only when it is less than full. On a phone a long drive name gets two lines before
// it truncates.
type TileLook = { name: string; you: string | null; lines: number; cut: boolean };
test('polish3 P17: drive tiles show your access only when it is less than full; on a phone a long name gets two lines', async () => {
  const browser = await launch();
  try {
    for (const phone of [false, true]) {
      const { tab } = await openIndex(browser, phone
        ? { userRole: 'member', width: 390, height: 844, touch: true }
        : { userRole: 'member' });
      const tiles: TileLook[] = await tab.evaluate((): TileLook[] => Array.from(document.querySelectorAll<HTMLElement>('[data-drive-card]')).map((card): TileLook => {
        const name = card.querySelector<HTMLElement>('[data-drive-name]')!;
        const lineHeight = Number.parseFloat(window.getComputedStyle(name).lineHeight);
        const you = Array.from(card.querySelectorAll('span')).find((s) => (s.textContent ?? '').startsWith('You: '));
        return { name: name.textContent ?? '', you: you?.textContent ?? null, lines: Math.round(name.getBoundingClientRect().height / lineHeight),
          cut: name.scrollHeight > name.clientHeight + 1 || name.scrollWidth > name.clientWidth + 1 };
      }));
      const where = phone ? '390' : '1280';
      const byName = (text: string) => tiles.find((t) => t.name.startsWith(text))!;
      assert.equal(byName('My drive').you, null, `${where}: no "You: Full access" on a drive you have full access to`);
      assert.equal(byName('Workspace').you, 'You: Can edit', `${where}: less than full still shows`);
      assert.equal(byName('Engineering with').you, 'You: Can edit');
      const long = byName('Engineering with');
      if (phone) assert.equal(long.lines, 2, `${where}: a long name takes two lines on a phone (${JSON.stringify(long)})`);
      else assert.equal(long.lines, 1, `${where}: one line on a desktop`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('Drives page (U10 d): at 390×844 every card is at least 44 px tall and nothing scrolls sideways', async () => {
  const browser = await launch();
  try {
    const { tab } = await openIndex(browser, { userRole: 'admin', unmanaged: 2, width: 390, height: 844, touch: true });
    const cards: Array<{ height: number; right: number }> = await tab.evaluate(() => Array.from(document.querySelectorAll('[data-drive-card]'))
      .map((el) => { const r = el.getBoundingClientRect(); return { height: r.height, right: r.right }; }));
    assert.equal(cards.length, INDEX_DRIVES.length);
    for (const card of cards) {
      assert.ok(card.height >= 44, `card height ${card.height}`);
      assert.ok(card.right <= 390, `card ends inside the viewport (${card.right})`);
    }
    const widths = await tab.evaluate(() => ({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
    assert.ok(widths.doc <= 390, `documentElement.scrollWidth ${widths.doc}`);
    assert.ok(widths.body <= 390, `body.scrollWidth ${widths.body}`);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page: on a phone a tap anywhere in the row of a folder opens and closes it', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('edit'), { width: 390, height: 844, touch: true });
    const row = tab.locator('[data-row]').filter({ has: tab.getByRole('button', { name: 'Specs', exact: true }) });
    const retry = tab.getByRole('link', { name: 'Retry policy' });
    const box = await row.boundingBox();
    assert.ok(box.height >= 44);
    await tab.touchscreen.tap(box.x + box.width / 2, box.y + 3);
    await retry.waitFor({ state: 'detached' });
    await tab.touchscreen.tap(box.x + box.width / 2, box.y + box.height - 3);
    await retry.waitFor();
    await tab.getByRole('button', { name: 'Actions for Specs' }).tap();
    await tab.getByRole('menuitem', { name: 'Rename' }).waitFor();
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page: a folder opens and closes by a click on its name, and is renamed, moved, deleted and restored from its menu', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, { ...still('edit'), chatFolders: { inside: 1, in_drive: true }, tree: {
      folders: [...TREE.folders, { id: 'f-2026', parent_folder_id: 'f-specs', name: '2026', position: 0 }, { id: 'f-old', parent_folder_id: null, name: 'Archive', position: 1 }],
      documents: TREE.documents,
    } });
    const choose = async (folder: string, item: string) => {
      await tab.getByRole('button', { name: `Actions for ${folder}`, exact: true }).click();
      await tab.getByRole('menuitem', { name: item }).click();
    };
    const retry = tab.getByRole('link', { name: 'Retry policy' });
    await retry.waitFor();
    await tab.getByRole('button', { name: 'Specs', exact: true }).click();
    await retry.waitFor({ state: 'detached' });
    await tab.getByRole('button', { name: 'Specs', exact: true }).click();
    await retry.waitFor();

    await choose('Specs', 'Rename');
    await tab.getByRole('textbox', { name: 'Folder name' }).fill('Plans');
    await tab.keyboard.press('Enter');
    await tab.getByRole('button', { name: 'Plans', exact: true }).waitFor();

    // It can't go into itself or the folder in it.
    await choose('Plans', 'Move…');
    const move = tab.getByRole('dialog', { name: /Move/ });
    await move.getByText('Everything in it moves too: 1 document and 1 folder.').waitFor();
    await move.getByText('changes who can open what is inside').waitFor();
    await move.getByRole('button', { name: /^Folder/ }).click();
    assert.deepEqual(await tab.getByRole('menuitemradio').allInnerTexts(), ['Top of the drive', 'Archive']);
    await tab.getByRole('menuitemradio', { name: 'Archive' }).click();
    await move.getByRole('button', { name: 'Move', exact: true }).click();
    await move.waitFor({ state: 'detached' });
    await tab.waitForFunction(() => document.querySelectorAll('[role="treegrid"] [data-row][aria-level="1"]').length === 4);

    // Moving a document in the same drive shows the same chat-folder access notice.
    await tab.getByRole('button', { name: 'Actions for Launch spec', exact: true }).click();
    await tab.getByRole('menuitem', { name: 'Move…' }).click();
    const docMove = tab.getByRole('dialog', { name: 'Move document' });
    await docMove.getByText('A chat has a folder in this drive. Moving into or out of it changes who can open what is inside.', { exact: true }).waitFor();
    await docMove.getByRole('button', { name: 'Cancel', exact: true }).click();
    await docMove.waitFor({ state: 'detached' });

    await choose('Plans', 'Delete');
    const remove = tab.getByRole('dialog', { name: /Delete/ });
    await remove.getByText('with everything in it: 1 document and 1 folder.').waitFor();
    await remove.getByText('The chat loses it, also after you restore it.').waitFor();
    await remove.getByRole('button', { name: 'Delete' }).click();
    await retry.waitFor({ state: 'detached' });
    await tab.getByRole('tab', { name: 'Trash 2' }).click();
    await tab.getByText('with 1 document and 1 folder').waitFor();
    await tab.getByRole('button', { name: 'Restore Plans' }).click();
    await tab.getByRole('button', { name: 'Restore Plans' }).waitFor({ state: 'detached' });
    await openTab(tab, 'Documents');
    await tab.getByRole('button', { name: 'Plans', exact: true }).waitFor();
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page: Move passes kind, folder_id, parent_document_id, and paused across desktop and phone', async () => {
  const browser = await launch();
  try {
    const nestedTree = {
      folders: [{ id: 'f-specs', parent_folder_id: null, name: 'Specs', position: 0 }],
      documents: [
        { id: 'doc1', title: 'Launch spec', kind: 'document', icon: null, folder_id: 'f-specs', parent_document_id: null, position: 0, updated_at: '2026-11-26T00:00:00Z', last_edited_at: daysAgo(5), last_edited_by: 'u-ana' },
        { id: 'doc2', title: 'Budget', kind: 'document', icon: null, folder_id: null, parent_document_id: 'doc1', position: 0, updated_at: '2026-11-26T00:00:00Z', last_edited_at: daysAgo(2), last_edited_by: 'viewer' },
        { id: 'doc-costs', title: 'Costs', kind: 'document', icon: null, folder_id: null, parent_document_id: 'doc2', position: 0, updated_at: '2026-11-26T00:00:00Z', last_edited_at: daysAgo(1), last_edited_by: 'viewer' },
        { id: 'doc3', title: 'Roadmap', kind: 'document', icon: null, folder_id: 'f-specs', parent_document_id: null, position: 1, updated_at: '2026-11-26T00:00:00Z', last_edited_at: daysAgo(1), last_edited_by: 'viewer' },
        { id: 'sheet1', title: 'Metrics', kind: 'spreadsheet', icon: null, folder_id: 'f-specs', parent_document_id: null, position: 2, updated_at: '2026-11-26T00:00:00Z', last_edited_at: daysAgo(1), last_edited_by: 'viewer' },
      ],
    };

    // 1. Desktop: nested page preselects Specs / Launch spec, prunes self+subtree+sheet, moves under Roadmap; sheet hides Pages.
    {
      const { tab } = await open(browser, { ...still('edit'), tree: nestedTree });
      await tab.getByRole('button', { name: 'Expand Launch spec' }).click();
      await tab.getByRole('button', { name: 'Actions for Budget' }).click();
      await tab.getByRole('menuitem', { name: 'Move…' }).click();
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      const placeBtn = dialog.getByRole('button', { name: 'Place: Specs / Launch spec' });
      await placeBtn.waitFor();
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);

      await placeBtn.click();
      assert.deepEqual(
        await tab.getByRole('menuitemradio').allInnerTexts(),
        ['Top of the drive', 'Specs', 'Specs / Launch spec', 'Specs / Roadmap'],
      );
      await tab.getByRole('menuitemradio', { name: 'Specs / Roadmap' }).click();
      const movedPage = tab.waitForRequest((r: any) => new URL(r.url()).pathname === '/api/documents/doc2/move' && r.method() === 'POST');
      await dialog.getByRole('button', { name: 'Move', exact: true }).click();
      assert.deepEqual((await movedPage).postDataJSON(), { drive_id: 'd1', folder_id: null, parent_document_id: 'doc3' });
      await dialog.waitFor({ state: 'detached' });

      // Spreadsheet hides Pages choices and moves to top of the drive.
      await tab.getByRole('button', { name: 'Actions for Metrics' }).click();
      await tab.getByRole('menuitem', { name: 'Move…' }).click();
      const sheetDialog = tab.getByRole('dialog', { name: 'Move document' });
      const sheetPlace = sheetDialog.getByRole('button', { name: 'Place: Specs' });
      await sheetPlace.waitFor();
      assert.equal(await sheetDialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
      await sheetPlace.click();
      assert.deepEqual(await tab.getByRole('menuitemradio').allInnerTexts(), ['Top of the drive', 'Specs']);
      await tab.getByRole('menuitemradio', { name: 'Top of the drive' }).click();
      const movedSheet = tab.waitForRequest((r: any) => new URL(r.url()).pathname === '/api/documents/sheet1/move' && r.method() === 'POST');
      await sheetDialog.getByRole('button', { name: 'Move', exact: true }).click();
      assert.deepEqual((await movedSheet).postDataJSON(), { drive_id: 'd1', folder_id: null, parent_document_id: null });
      await sheetDialog.waitFor({ state: 'detached' });
      await tab.close();
    }

    // 2. Paused workspace keeps Move disabled even after selecting a new place.
    {
      const { tab, requests } = await open(browser, { ...still('edit'), tree: nestedTree, paused: true });
      await tab.getByRole('button', { name: 'Expand Launch spec' }).click();
      await tab.getByRole('button', { name: 'Actions for Budget' }).click();
      await tab.getByRole('menuitem', { name: 'Move…' }).click();
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      await dialog.getByText(/workspace is paused/i).waitFor();
      await dialog.getByRole('button', { name: 'Place: Specs / Launch spec' }).click();
      await tab.getByRole('menuitemradio', { name: 'Specs / Roadmap' }).click();
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isEnabled(), false);
      assert.equal(requests.some((p) => p.endsWith('/move')), false);
      await tab.close();
    }

    // 3. Phone 390px: opens Place in raised sheet and moves with zero horizontal overflow.
    {
      const { tab } = await open(browser, { ...still('edit'), tree: nestedTree }, { width: 390, height: 844, touch: true });
      await tab.getByRole('button', { name: 'Expand Launch spec' }).click();
      await tab.getByRole('button', { name: 'Actions for Budget' }).click();
      await tab.getByRole('menuitem', { name: 'Move…' }).click();
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      const placeBtn = dialog.getByRole('button', { name: 'Place: Specs / Launch spec' });
      await placeBtn.waitFor();
      await placeBtn.click();
      await tab.getByRole('menuitemradio', { name: 'Specs / Roadmap' }).click();
      const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `phone drive move has no horizontal overflow (${overflow})`);
      const movedPhone = tab.waitForRequest((r: any) => new URL(r.url()).pathname === '/api/documents/doc2/move' && r.method() === 'POST');
      await dialog.getByRole('button', { name: 'Move', exact: true }).click();
      assert.deepEqual((await movedPhone).postDataJSON(), { drive_id: 'd1', folder_id: null, parent_document_id: 'doc3' });
      await dialog.waitFor({ state: 'detached' });
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('Drive page: mid-move tree refresh preserves links_work_again notice, and drive 401/403/404 access loss closes Move dialog without reopening on recovery', async () => {
  const browser = await launch();
  try {
    const archive = {
      id: 'd2',
      name: 'Archive',
      icon: null,
      kind: 'open',
      system_key: null,
      role: 'edit',
      default_role: 'edit',
      frozen: false,
      pinned: false,
      admin_listed: false,
      is_member: true,
      is_mine: false,
      owner_name: null,
    };

    // 1. Background tree refresh removes doc2 from d1 while POST /move is still in flight; dialog stays mounted and delivers links_work_again.
    {
      let notifyMoveInFlight!: () => void;
      let releaseMove!: () => void;
      const moveInFlight = new Promise<void>((resolve) => {
        notifyMoveInFlight = resolve;
      });
      const moveGate = new Promise<void>((resolve) => {
        releaseMove = resolve;
      });
      let removedFromD1 = false;
      const { tab } = await open(browser, {
        ...still('edit'),
        extraDrives: [archive],
        linksWorkAgain: true,
        onTree: () => {
          if (!removedFromD1) {
            return null;
          }
          return {
            status: 200,
            body: {
              folders: TREE.folders,
              documents: TREE.documents.filter((d) => d.id !== 'doc2'),
            },
          };
        },
        onMove: async (id, _body, store) => {
          removedFromD1 = true;
          store.documents = store.documents.filter((d) => d.id !== id);
          notifyMoveInFlight();
          await moveGate;
          return { status: 200, body: { moved_ids: [id], links_work_again: true } };
        },
      }, { swr: { focusThrottleInterval: 0, dedupingInterval: 0 } });
      await tab.getByRole('button', { name: 'Actions for Budget' }).click();
      await tab.getByRole('menuitem', { name: 'Move…' }).click();
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      await dialog.getByRole('button', { name: 'Place: Top of the drive' }).waitFor();
      await dialog.getByRole('button', picker('Drive')).click();
      await tab.getByRole('menuitemradio', { name: 'Archive', exact: true }).click();
      await dialog.getByRole('button', { name: 'Place: Top of the drive' }).waitFor();

      await dialog.getByRole('button', { name: 'Move', exact: true }).click();
      await moveInFlight;

      // Trigger focus revalidation so d1's tree refreshes without doc2 BEFORE the POST /move reply arrives.
      const treeRefreshed = tab.waitForResponse((res: any) => (
        new URL(res.url()).pathname === '/api/drives/d1/tree' && res.request().method() === 'GET'
      ));
      await tab.evaluate(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await treeRefreshed;
      assert.equal(await dialog.count(), 1, 'dialog remains mounted while move is in flight');

      releaseMove();
      await dialog.waitFor({ state: 'detached' });
      await tab.getByRole('status').filter({ hasText: 'Its links for people outside work again.' }).waitFor();
      await tab.close();
    }

    // 2. Losing drive access (401, 403, and 404) while the drive page's Move dialog is open closes it and keeps it closed if the tree later recovers on background revalidation.
    for (const status of [401, 403, 404] as const) {
      let revoked = false;
      const { tab } = await open(browser, {
        ...still('edit'),
        extraDrives: [archive],
        onTree: () => {
          if (!revoked) {
            return null;
          }
          if (status === 401) {
            return {
              status,
              body: { error: 'Unauthorized', code: 'UNAUTHORIZED' },
            };
          }
          return {
            status,
            body: {
              error: status === 403 ? 'You don’t have access to this drive' : 'Drive not found',
              code: status === 403 ? 'FORBIDDEN' : 'NOT_FOUND',
            },
          };
        },
      }, { swr: { focusThrottleInterval: 0, dedupingInterval: 0, errorRetryCount: 0 } });
      await tab.getByRole('button', { name: 'Actions for Budget' }).click();
      await tab.getByRole('menuitem', { name: 'Move…' }).click();
      const dialog = tab.getByRole('dialog', { name: 'Move document' });
      await dialog.getByRole('button', { name: 'Place: Top of the drive' }).waitFor();

      revoked = true;
      const treeDenied = tab.waitForResponse((res: any) => (
        new URL(res.url()).pathname === '/api/drives/d1/tree' && res.status() === status
      ));
      await tab.evaluate(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await treeDenied;
      await dialog.waitFor({ state: 'detached' });
      await tab.getByRole('button', { name: 'Try again' }).waitFor();
      assert.equal(await tab.getByRole('button', { name: 'Move', exact: true }).count(), 0);

      // Access returns on a later background revalidation: the Move dialog must stay closed until explicitly reopened.
      revoked = false;
      const treeRecovered = tab.waitForResponse((res: any) => (
        new URL(res.url()).pathname === '/api/drives/d1/tree' && res.status() === 200
      ));
      await tab.evaluate(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await treeRecovered;
      await tab.getByRole('link', { name: 'Budget' }).waitFor();
      assert.equal(await dialog.count(), 0, `${status}: background recovery does not silently reopen Move dialog`);
      assert.equal(await tab.getByRole('button', { name: 'Move', exact: true }).count(), 0);

      // Explicitly opening Move from the row menu works again.
      await tab.getByRole('button', { name: 'Actions for Budget' }).click();
      await tab.getByRole('menuitem', { name: 'Move…' }).click();
      await dialog.getByRole('button', { name: 'Place: Top of the drive' }).waitFor();
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('Drive page: New folder keeps draft and refocuses on repeat, and Escape cancels cleanly', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('edit'));
    const newFolderBtn = tab.getByRole('button', { name: 'New folder' });
    const folderInput = tab.getByRole('textbox', { name: 'Folder name' });

    await newFolderBtn.click();
    await folderInput.waitFor();
    assert.equal(await tab.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Folder name');

    // Even whitespace-only input is preserved and refocused when clicking New folder again.
    await folderInput.fill('   ');
    await newFolderBtn.click();
    assert.equal(await folderInput.count(), 1, 'repeat New folder keeps input open for whitespace');
    assert.equal(await folderInput.inputValue(), '   ', 'whitespace draft stays intact');
    assert.equal(await tab.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Folder name');

    // Non-empty draft is preserved and refocused on repeat click.
    await folderInput.fill('Q4 Specs');
    await newFolderBtn.click();
    assert.equal(await folderInput.count(), 1, 'repeat New folder keeps input open');
    assert.equal(await folderInput.inputValue(), 'Q4 Specs', 'typed folder name stays intact');
    assert.equal(await tab.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Folder name');

    // Escape cancels the inline folder form and returns focus to the New folder button.
    await tab.keyboard.press('Escape');
    await folderInput.waitFor({ state: 'detached' });
    assert.equal(await tab.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'New folder');

    // Reopening starts fresh.
    await newFolderBtn.click();
    await folderInput.waitFor();
    assert.equal(await folderInput.inputValue(), '');
    assert.equal(await tab.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Folder name');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Drive page: deleting a document from the drive tree focuses the drive heading instead of body', async () => {
  const browser = await launch();
  try {
    const { tab } = await open(browser, still('edit'));
    await tab.getByRole('button', { name: 'Actions for Launch spec' }).click();
    await tab.getByRole('menuitem', { name: 'Delete' }).click();
    const dialog = tab.getByRole('dialog', { name: 'Delete this document?' });
    await dialog.waitFor();
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await tab.getByRole('link', { name: 'Launch spec' }).waitFor({ state: 'detached' });

    const focused = await tab.evaluate(() => ({
      tag: document.activeElement?.tagName ?? null,
      text: document.activeElement?.textContent?.trim() ?? null,
      tabIndex: document.activeElement instanceof HTMLElement ? document.activeElement.tabIndex : null,
    }));
    assert.equal(focused.tag, 'H1', `expected drive heading focus after tree delete, got ${JSON.stringify(focused)}`);
    assert.equal(focused.text, 'Plans');
    assert.equal(focused.tabIndex, -1);
    await tab.close();
  } finally {
    await browser.close();
  }
});
