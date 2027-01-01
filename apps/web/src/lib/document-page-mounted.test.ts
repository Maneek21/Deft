// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import * as Y from 'yjs';
import { correctStrayContent, jsonToYDoc, yDocToJson } from '@deft/doc-schema';
import { createEmptySnapshot, evaluateSheet, sheetToYDoc, yDocToSnapshot } from '@deft/sheet-schema';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { PAPER_EDITOR_CLASS, paperPage, paperTaskView, type PaperRow } from '../../test/mounted/paper-169';
import { tapSize } from '../../test/mounted/tap-area';

// The real /d/[documentId] page inside the real AuthProvider, mounted in
// Chromium with the API mocked and the app's Tailwind utilities, at a phone
// width (390 px) and a desktop width (1280 px) (plan Task F12). Where live
// editing is on, the test plays F7's /collab server over Playwright's
// WebSocket routing: it authenticates the provider, sends the document's Yjs
// state, awareness states and later updates, or closes with F7's codes.
// - With live editing off (`live: false`), the page renders content_json
//   read-only, with no editor toolbar and nothing past the viewport.
// - The history panel lists F8's versions (a side panel on a desktop, a
//   bottom sheet on a phone); a restore answered 503 says "Busy, try again".
// - A guest, even with edit, has no History and never asks for the version
//   list (G2, the owner's ruling of 4 Dec 2026).
// - Presence and carets name people by user id through the members list (the
//   people rule): a guest sees "A collaborator" for someone they share no
//   chat with, and never their id.
// - A 403 or 404 on the read-only copy's own request ends the page: nothing
//   cached stays on screen (rule C4).
// - An editor uploads images through POST /api/upload?document_id= (toolbar
//   and paste); a viewer has no upload control.
// - A new image a viewer gets 404 for shows "Image unavailable. Retrying…" and appears
//   once the document updates and the file answers; changes every 300 ms
//   never make it fetch more often than its backoff steps allow.
// - While the workspace is paused the title can't be edited; the share
//   dialog says which later pages need a fresh share, behind "How this works".
// - The Share dialog (plan U8, design 3.3): the general-access row, the role
//   pickers by keyboard, Remove access, Copy link and Done; a private drive's
//   member names are read (GET /api/drives/:id/members) only by someone with
//   full access on the drive, and only once "Show members" is opened (C4);
//   at 390 px with touch every target is at least 44×44.
// The page loads the app styles (U1's appStyles: globals.css with its tokens
// and component classes, plus the Tailwind utilities for the files under test)
// in appHtml({ theme: 'dark' }).
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';

const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  // next/dynamic is React.lazy with Suspense (Next's own description); the stub is that.
  'next/dynamic': "import { createElement, lazy, Suspense } from 'react'; export default function dynamic(load, options = {}) { const Lazy = lazy(() => load().then((m) => ({ default: m && m.default ? m.default : m }))); return function Dynamic(props) { return createElement(Suspense, { fallback: options.loading ? createElement(options.loading) : null }, createElement(Lazy, props)); }; }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

let bundled: { js: string; css: string } | null = null;
async function bundle(): Promise<{ js: string; css: string }> {
  if (bundled) return bundled;
  const page = path.join(web, 'src/app/(app)/d/[documentId]/page.tsx');
  const driveDetailPage = path.join(web, 'src/app/(app)/drive/[driveId]/page.tsx');
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const result = await build({
    stdin: {
      contents: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import DocumentRoute from ${JSON.stringify(page)};
import DriveDetailPage from ${JSON.stringify(driveDetailPage)};
import { AuthProvider } from ${JSON.stringify(auth)};
import { usePathname } from 'next/navigation';
import { Toasts } from ${JSON.stringify(path.join(web, 'src/components/toast.tsx'))};
import { LostChangesNotice } from ${JSON.stringify(path.join(web, 'src/components/documents/lost-changes-notice.tsx'))};
import { CopyByHand } from ${JSON.stringify(path.join(web, 'src/components/copy-by-hand.tsx'))};
import { Sidebar } from ${JSON.stringify(path.join(web, 'src/components/sidebar.tsx'))};
import { useAuth } from ${JSON.stringify(auth)};
import { getSocket } from ${JSON.stringify(path.join(web, 'src/lib/socket.ts'))};
import { setActiveSessionCacheScope, setActiveSessionRole } from ${JSON.stringify(path.join(web, 'src/lib/session-cache.ts'))};
window.__deftGetSocket = getSocket;
window.__deftSetSessionScope = setActiveSessionCacheScope;
window.__deftSetSessionRole = setActiveSessionRole;
window.__deftTestParams = { documentId: 'doc1' };
// Any other address is another page of the app: the document's page closes, the tab stays.
const Menu = () => { const [mobileOpen, setMobileOpen] = useState(false); window.__deftOpenMenu = () => setMobileOpen(true); return useAuth().user && window.__deftSideMenu ? createElement(Sidebar, { spaces: [], activeSpaceId: null, onSelectSpace() {}, presence: new Map(), mobileOpen, setMobileOpen }) : null; };
const Who = () => { const { user, login } = useAuth(); return window.__deftSideMenu ? createElement('button', { onClick: () => login('next@deft.test', 'x').catch(() => {}) }, user ? 'Here: ' + user.name : 'Nobody') : null; };
const Outside = () => (window.__deftOutsideControl ? createElement('button', { type: 'button', 'data-outside-control': '' }, 'Outside control') : null);
const Screen = () => {
  const pathname = usePathname();
  if (pathname.startsWith('/d/')) return createElement(DocumentRoute);
  if (window.__deftMountDrive && pathname.startsWith('/drive/')) {
    window.__deftTestParams = { driveId: decodeURIComponent(pathname.slice('/drive/'.length)) };
    return createElement(DriveDetailPage);
  }
  return createElement('p', null, 'Another page');
};
// The app's messages, as its layout shows them around every page.
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Menu), createElement(Who), createElement(Outside), createElement(Screen), createElement('div', { style: { position: 'fixed', bottom: 0, right: 0, width: 360, zIndex: 50 } }, createElement(Toasts), createElement(LostChangesNotice)), createElement(CopyByHand)));`,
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
    define: {
      'process.env.NODE_ENV': '"test"',
      'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN),
      'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN),
    },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        // The page harness (DOCS-UI U13): the navigable next/navigation stub, route params through window.__deftTestParams.
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/(navigation|link|dynamic)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  // The app styles (U1): globals.css (tokens, .deft-btn, .deft-control, .sr-only) and the
  // Tailwind utilities for the document page's own files, the controls and the overlay primitives.
  // U13: the presence avatars (person-avatar.tsx) and the page's states (empty-state.tsx) too.
  const css = await appStyles(['src/components/documents', 'src/app/(app)/d', 'src/lib/editor', 'src/components/person-avatar.tsx', 'src/components/empty-state.tsx', 'src/components/sidebar.tsx', 'src/components/overlay-primitives.tsx', 'src/components/confirm-dialog.tsx',
    'src/components/record-key.tsx', 'src/components/status-mark.tsx', 'test/mounted/paper-169.ts']);
  bundled = { js: result.outputFiles[0].text as string, css };
  return bundled;
}

// --- Hocuspocus frames (lib0 encoding), for playing the /collab server ---

function varUint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
  return out;
}
function concat(...parts: Array<number[] | Uint8Array>): Buffer {
  return Buffer.concat(parts.map((part) => Buffer.from(part)));
}
const varBytes = (bytes: Uint8Array) => concat(varUint(bytes.length), bytes);
const varString = (s: string) => varBytes(new TextEncoder().encode(s));
function readVarUint(bytes: Uint8Array, at: { pos: number }): number {
  let value = 0;
  let shift = 0;
  for (;;) {
    const byte = bytes[at.pos++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return value;
    shift += 7;
  }
}
function readVarString(bytes: Uint8Array, at: { pos: number }): string {
  const length = readVarUint(bytes, at);
  const text = new TextDecoder().decode(bytes.subarray(at.pos, at.pos + length));
  at.pos += length;
  return text;
}
const frames = {
  authenticated: (name: string, scope: 'read-write' | 'readonly') => concat(varString(name), [2], [2], varString(scope)),
  syncStep1: (name: string, vector: Uint8Array) => concat(varString(name), [0], [0], varBytes(vector)),
  syncStep2: (name: string, update: Uint8Array) => concat(varString(name), [0], [1], varBytes(update)),
  update: (name: string, update: Uint8Array) => concat(varString(name), [0], [2], varBytes(update)),
  /** The server's answer to a change of the client: it is in the server's copy. */
  applied: (name: string) => concat(varString(name), [8], [1]),
  awareness: (name: string, states: Array<{ clientId: number; clock: number; state: unknown }>) => concat(varString(name), [1],
    varBytes(concat(varUint(states.length), ...states.flatMap((s) => [Buffer.from(varUint(s.clientId)), Buffer.from(varUint(s.clock)), varString(JSON.stringify(s.state))])))),
};

/** The server's copy of the document: a paragraph per text, then an image when `imageFileId` is set. */
function serverDoc(texts: string | string[], imageFileId?: string) {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  const yTexts = (Array.isArray(texts) ? texts : [texts]).map((text) => {
    const paragraph = new Y.XmlElement('paragraph');
    const yText = new Y.XmlText();
    yText.insert(0, text);
    paragraph.insert(0, [yText]);
    fragment.insert(fragment.length, [paragraph]);
    return yText;
  });
  if (imageFileId) {
    const image = new Y.XmlElement('image');
    image.setAttribute('fileId', imageFileId);
    image.setAttribute('alt', 'Chart');
    fragment.insert(fragment.length, [image]);
  }
  return { doc, fragment, yTexts };
}

type Collab =
  | { mode: 'close'; code: number; reason: string }
  | { mode: 'sync'; doc: Y.Doc; scope?: 'read-write' | 'readonly'; awareness?: () => Array<{ clientId: number; clock: number; state: unknown }>;
      /** While true, or a close code, a connection opens and is closed at its first message. */
      down?: () => boolean | number | { code: number; reason: string } };

/**
 * Plays /collab for one tab: closes with a code, or authenticates, sends the
 * document on the first sync step, then the awareness states (again a little
 * later, after the editor is up), and every later change to `doc`.
 */
async function playCollab(tab: any, collab: Collab) {
  const sockets: any[] = [];
  await tab.routeWebSocket(/\/collab$/, (ws: any) => {
    sockets.push(ws);
    const name = 'doc:doc1';
    if (collab.mode === 'close') {
      ws.close({ code: collab.code, reason: collab.reason });
      return;
    }
    const down = collab.down?.();
    if (down) {
      ws.onMessage(() => ws.close(typeof down === 'object' ? down : { code: down === true ? 1011 : down }));
      return;
    }
    const onUpdate = (update: Uint8Array, origin: unknown) => { if (origin !== ws) ws.send(frames.update(name, update)); };
    collab.doc.on('update', onUpdate);
    ws.onClose(() => collab.doc.off('update', onUpdate));
    const sendAwareness = () => { const states = collab.awareness?.(); if (states?.length) ws.send(frames.awareness(name, states)); };
    ws.onMessage((message: string | Buffer) => {
      if (typeof message === 'string') return;
      const bytes = new Uint8Array(message);
      const at = { pos: 0 };
      readVarString(bytes, at);
      const type = readVarUint(bytes, at);
      if (type === 2) ws.send(frames.authenticated(name, collab.scope ?? 'read-write'));
      if (type !== 0) return;
      const step = readVarUint(bytes, at);
      if (step === 0) {
        ws.send(frames.syncStep2(name, Y.encodeStateAsUpdate(collab.doc)));
        ws.send(frames.syncStep1(name, Y.encodeStateVector(collab.doc)));
        sendAwareness();
        setTimeout(sendAwareness, 600);
        setTimeout(sendAwareness, 1500);
      } else if (collab.scope !== 'readonly') {
        // The client's own changes (sync step 2 or an update) land on the server's copy.
        const length = readVarUint(bytes, at);
        Y.applyUpdate(collab.doc, bytes.subarray(at.pos, at.pos + length), ws);
        ws.send(frames.applied(name));
      }
    });
  });
  return sockets;
}

const CONTENT = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { id: 'b1', level: 2 }, content: [{ type: 'text', text: 'Goals' }] },
    { type: 'paragraph', attrs: { id: 'b2' }, content: [{ type: 'text', text: 'Ship the checkout redesign.' }] },
  ],
};

const DOCUMENT = {
  id: 'doc1',
  title: 'Launch spec',
  icon: null,
  drive: { id: 'd1', name: 'Engineering', kind: 'open' },
  folder_id: null,
  parent_document_id: null,
  breadcrumb: [{ type: 'drive', id: 'd1', title: 'Engineering' }, { type: 'document', id: 'doc1', title: 'Launch spec' }],
  role: 'edit',
  last_edited_by: 'u-ana',
  last_edited_at: new Date(Date.now() - 5 * 60_000).toISOString(),
  is_template: false,
  live: false,
  content_json: CONTENT,
};

const VERSIONS = [
  { id: 'v-named', kind: 'named', name: 'Sent to client, v2', title: 'Launch spec', created_by: 'u-ana', agent_user_id: null, created_at: new Date(Date.now() - 60 * 60_000).toISOString(), size_bytes: 812 },
  { id: 'v-auto', kind: 'auto', name: null, title: 'Launch spec', created_by: 'u-ana', agent_user_id: null, created_at: new Date(Date.now() - 3 * 60 * 60_000).toISOString(), size_bytes: 640 },
];

const MEMBERS = [{ id: 'u-ana', name: 'Ana Rao', kind: 'human', avatar_url: null }, { id: 'viewer', name: 'Viewer', kind: 'human', avatar_url: null }];

/** A 1×1 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = PNG_CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const kind = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc32(Buffer.concat([kind, data])), 0);
  return Buffer.concat([len, kind, data, crc]);
}

function makePng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 3] = 46;
    row[2 + x * 3] = 118;
    row[3 + x * 3] = 196;
  }
  const raw = Buffer.alloc(row.length * height);
  for (let y = 0; y < height; y += 1) row.copy(raw, y * row.length);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_800X600 = makePng(800, 600);
const PNG_600X900 = makePng(600, 900);

type Reply = { status: number; body?: unknown; bytes?: Buffer; contentType?: string };
type Options = {
  /** The caret label's fade is motion, so a test of it asks for full motion; the rest measure at rest. */
  motion?: 'reduce' | 'no-preference';
  document?: Record<string, unknown>;
  members?: unknown[];
  collab?: Collab;
  /** GET /api/documents/doc1?content=1. */
  content?: () => Reply;
  /** POST /api/upload (full URL). */
  upload?: (url: URL) => Reply;
  /** GET /api/files/:id (return null to simulate a network failure). */
  file?: (id: string, headers: Record<string, string>) => Reply | null | Promise<Reply | null>;
  /** POST /api/native-mentions/resolve. */
  resolveMentions?: (body: unknown) => Reply | Promise<Reply>;
  /** Non-origin requests (e.g. external https images). */
  external?: (url: URL, headers: Record<string, string>) => Reply | null;
  /** Text to wait for before the test starts; null waits for nothing. */
  ready?: string | null;
  /** GET /api/documents/doc1 (without ?content=1): another answer than the document (DOCS-UI U13). */
  documentReply?: () => Reply;
  /** GET /api/documents/doc1 (without ?content=1) answers only once this settles (DOCS-UI U13). */
  documentGate?: Promise<void>;
  /** GET /api/documents/doc1/versions's versions (VERSIONS when not given). */
  versions?: unknown[];
  /** POST /api/documents/doc1/versions/:id/restore (503 BUSY when not given). */
  restore?: (versionId: string) => Reply;
  /** GET /api/documents/doc1/versions/:id's content_json (CONTENT when not given). */
  versionContent?: unknown;
  /** GET /api/documents/doc1/versions/:id answers only once this settles (polish2 r1: the check before Restore). */
  versionGate?: Promise<void>;
  /** GET /api/documents/doc1/versions/:id's status (200 when not given; read on each request): anything else answers an error. */
  versionStatus?: number | (() => number);
  /** Milliseconds each GET /api/documents/doc1/versions/:id takes to answer (polish3 r1: bounded row checks). */
  versionDelay?: number;
  /** GET /api/documents/doc1/shares. */
  shares?: unknown[];
  /** GET /api/drives's drives. */
  drives?: unknown[];
  /** GET /api/drives/:id/members's members. */
  driveMembers?: unknown[];
  /** The viewport's height (800 by default). */
  height?: number;
  /** A touch screen. */
  touch?: boolean;
  /** A phone: a finger is its main pointer. */
  mobile?: boolean;
  /** Browser permissions (the clipboard). */
  permissions?: string[];
  /** Milliseconds a share PATCH or DELETE takes to answer. */
  writeDelay?: number;
  /** GET /api/documents/doc1/comments's threads (6b final review I4); not answered when not given. */
  comments?: unknown[] | (() => unknown[]);
  /** The page's path and query (`/d/doc1` when not given), for links such as `?comment=` (I4). */
  path?: string;
  /** The signed-in person's workspace role (GET /api/auth/me). Default: member. */
  viewerRole?: 'member' | 'guest';
  /** POST /api/task-views/rows's rows; not answered when not given. */
  taskRows?: unknown[];
  /** The app's side menu, and a button that says who is here and signs the next person in. */
  sideMenu?: boolean;
  /** GET /api/documents/capabilities; not answered when not given. */
  capabilities?: unknown;
  /** GET /api/auth/me paused notice. */
  paused?: { reason: string } | null;
  /** GET /api/drives response override. */
  drivesReply?: () => Reply | Promise<Reply>;
  /** GET /api/drives/:id/tree response. */
  driveTree?: (driveId: string) => Reply | Promise<Reply>;
  /** Color theme for appHtml. Default: 'dark'. */
  theme?: 'dark' | 'light';
  /** POST /api/documents response. */
  createDocument?: (body: unknown) => Reply | Promise<Reply>;
  /** Mount the real DriveDetailPage when navigating to /drive/:id. */
  mountDrive?: boolean;
  /** Render a focusable control outside the page to test focus non-stealing. */
  outsideControl?: boolean;
  /** DELETE /api/documents/doc1 response. */
  deleteDocument?: () => Reply | Promise<Reply>;
  /** GET /api/drives/:id response. */
  driveDetail?: (driveId: string) => Reply | Promise<Reply>;
  /** GET /api/drives/:id/trash response. */
  driveTrash?: (driveId: string) => Reply | Promise<Reply>;
};

/** A share row as GET /api/documents/:id/shares answers it. */
const SHARES = [
  { id: 's-ana', principal_type: 'user', principal_id: 'u-ana', role: 'comment', name: 'Ana Rao', shared_by: 'viewer', created_at: new Date(Date.now() - 2 * 86_400_000).toISOString() },
  { id: 's-hidden', principal_type: 'space', principal_id: null, role: 'view', name: null, shared_by: null, created_at: new Date(Date.now() - 5 * 3_600_000).toISOString() },
];

/** The viewer's row for a drive in GET /api/drives. */
const driveRow = (over: Record<string, unknown>) => ({
  id: 'd1', name: 'Engineering', icon: null, kind: 'open', system_key: null, role: 'edit', default_role: 'edit', frozen: false,
  pinned: false, admin_listed: false, is_member: false, is_mine: false, owner_name: null, ...over,
});

/** A private drive's members, with names someone without full access must never see. */
const DRIVE_MEMBERS = [
  { id: 'm1', principal_type: 'user', principal_id: 'u-priya', role: 'full', is_link: false, name: 'Priya Kaur', added_by: null, created_at: '2026-11-01T00:00:00Z' },
  { id: 'm2', principal_type: 'user', principal_id: 'u-omar', role: 'edit', is_link: false, name: 'Omar Haddad', added_by: null, created_at: '2026-11-01T00:00:00Z' },
];

async function open(browser: any, width: number, options: Options = {}) {
  const tab = await browser.newPage({ reducedMotion: options.motion ?? 'reduce',
    viewport: { width, height: options.height ?? 800 },
    ...(options.touch ? { hasTouch: true } : {}),
    ...(options.mobile ? { isMobile: true } : {}),
    ...(options.permissions ? { permissions: options.permissions } : {}),
  });
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  if (process.env.DEFT_TEST_PAGE_LOG) {
    tab.on('pageerror', (error: Error) => console.log('[pageerror]', error.message));
    tab.on('console', (message: any) => console.log(`[console.${message.type()}]`, message.text()));
    tab.on('request', (request: any) => console.log('[request]', request.method(), request.url()));
  }
  const restores: string[] = [];
  /** GET /api/documents/doc1/versions/:id: how many, and the most answered at once. */
  const versionReads = { total: 0, inFlight: 0, max: 0 };
  /** Every API request, as "METHOD /path", with its JSON body when it has one. */
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  tab.on('request', (request: any) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith('/api/')) return;
    let body: unknown = null;
    try { body = request.postDataJSON(); } catch { body = null; }
    requests.push({ method: request.method(), path: url.pathname, body });
  });
  /** Every non-origin request (for external image and blocked-scheme checks). */
  const externalRequests: Array<{ url: string; referer: string | undefined }> = [];
  /** Every GET under /api/documents/doc1/versions, by path (G2: a guest's page asks for none). */
  const versionPaths: string[] = [];
  const document = { ...DOCUMENT, ...options.document };
  /** The server's shares: PATCH and DELETE change them. */
  let shares: unknown[] = [...(options.shares ?? [])];
  const { js, css } = await bundle();
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const reply = (r: Reply) => r.bytes
      ? route.fulfill({ status: r.status, contentType: r.contentType ?? 'image/png', body: r.bytes })
      : route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body ?? {}) });
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) =>
      route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(body) });
    if (url.origin !== ORIGIN) {
      const headers = request.headers() as Record<string, string>;
      externalRequests.push({ url: request.url(), referer: headers.referer });
      const ext = options.external?.(url, headers) ?? null;
      return ext ? reply(ext) : route.abort();
    }
    if (url.pathname === '/d/doc1') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: options.theme ?? 'dark', css }) });
    if (url.pathname === '/api/auth/me') {
      return send(200, {
        user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: options.viewerRole ?? 'member' },
        org: { id: 'org', name: 'Acme', slug: 'acme' },
        ...(options.paused ? { paused: options.paused } : {}),
      });
    }
    if (url.pathname === '/api/documents/doc1' && method === 'GET') {
      if (url.searchParams.get('content') === '1') return options.content ? reply(options.content()) : send(200, { document });
      if (options.documentGate) await options.documentGate;
      if (options.documentReply) return reply(options.documentReply());
      return send(200, { document });
    }
    if (url.pathname === '/api/documents/capabilities' && method === 'GET' && options.capabilities) return send(200, options.capabilities);
    if (url.pathname === '/api/members' && method === 'GET') return send(200, options.members ?? MEMBERS);
    if (url.pathname === '/api/documents/doc1/comments' && method === 'GET' && options.comments) {
      return send(200, typeof options.comments === 'function' ? options.comments() : options.comments);
    }
    if (url.pathname === '/api/spaces' && method === 'GET') return send(200, []);
    if (url.pathname === '/api/task-views/rows' && method === 'POST' && options.taskRows) return send(200, { rows: options.taskRows });
    if (url.pathname === '/api/documents/doc1/shares' && method === 'GET') return send(200, { shares });
    const shareWrite = /^\/api\/documents\/doc1\/shares\/([^/]+)$/.exec(url.pathname);
    if (shareWrite && (method === 'PATCH' || method === 'DELETE')) {
      // The server's copy changes as the write says, so the re-read shows it.
      if (options.writeDelay) await new Promise((resolve) => setTimeout(resolve, options.writeDelay));
      const id = decodeURIComponent(shareWrite[1]!);
      if (method === 'DELETE') shares = shares.filter((s) => (s as { id: string }).id !== id);
      else {
        const role = (request.postDataJSON() as { role?: string } | null)?.role;
        shares = shares.map((s) => ((s as { id: string }).id === id && role ? { ...(s as object), role } : s));
      }
      return send(200, { success: true });
    }
    if (url.pathname === '/api/drives' && method === 'GET') {
      if (options.drivesReply) {
        return reply(await options.drivesReply());
      }
      return send(200, { notes_move_pending: false, drives: options.drives ?? [driveRow({})] });
    }
    if (url.pathname === '/api/documents/doc1' && method === 'DELETE' && options.deleteDocument) {
      return reply(await options.deleteDocument());
    }
    const driveDetailMatch = /^\/api\/drives\/([^/]+)$/.exec(url.pathname);
    if (driveDetailMatch && method === 'GET' && options.driveDetail) {
      return reply(await options.driveDetail(decodeURIComponent(driveDetailMatch[1]!)));
    }
    const driveTrashMatch = /^\/api\/drives\/([^/]+)\/trash$/.exec(url.pathname);
    if (driveTrashMatch && method === 'GET' && options.driveTrash) {
      return reply(await options.driveTrash(decodeURIComponent(driveTrashMatch[1]!)));
    }
    if (url.pathname === '/api/documents/favorites' && method === 'GET' && options.mountDrive) {
      return send(200, { documents: [] });
    }
    const driveTreeMatch = /^\/api\/drives\/([^/]+)\/tree$/.exec(url.pathname);
    if (driveTreeMatch && method === 'GET' && options.driveTree) {
      return reply(await options.driveTree(decodeURIComponent(driveTreeMatch[1]!)));
    }
    if (url.pathname === '/api/drive-files/capabilities' && method === 'GET' && options.driveTree) {
      return send(200, { files_enabled: false });
    }
    if (url.pathname === '/api/documents' && method === 'POST' && options.createDocument) {
      let body: unknown = null;
      try {
        body = request.postDataJSON();
      } catch {
        body = null;
      }
      return reply(await options.createDocument(body));
    }
    if (/^\/api\/drives\/[^/]+\/members$/.test(url.pathname) && method === 'GET') return send(200, { members: options.driveMembers ?? DRIVE_MEMBERS, admin_changes: [], admin_path: false });
    if (url.pathname.startsWith('/api/documents/doc1/versions') && method === 'GET') versionPaths.push(url.pathname);
    const versions = (options.versions ?? VERSIONS) as Array<{ id: string }>;
    if (url.pathname === '/api/documents/doc1/versions' && method === 'GET') return send(200, { versions, next_before: null });
    const versionRead = /^\/api\/documents\/doc1\/versions\/([^/]+)$/.exec(url.pathname);
    if (versionRead && method === 'GET') {
      versionReads.total += 1;
      versionReads.inFlight += 1;
      versionReads.max = Math.max(versionReads.max, versionReads.inFlight);
      if (options.versionDelay) await new Promise((resolve) => setTimeout(resolve, options.versionDelay));
      versionReads.inFlight -= 1;
      if (options.versionGate) await options.versionGate;
      const versionStatus = typeof options.versionStatus === 'function' ? options.versionStatus() : options.versionStatus;
      if (versionStatus && versionStatus !== 200) return send(versionStatus, { error: 'Failed to read the version', code: 'INTERNAL_ERROR' });
      const version = versions.find((v) => v.id === decodeURIComponent(versionRead[1]!));
      return version ? send(200, { version: { ...version, content_json: options.versionContent ?? CONTENT } }) : send(404, { error: 'Version not found', code: 'NOT_FOUND' });
    }
    const restore = /^\/api\/documents\/doc1\/versions\/([^/]+)\/restore$/.exec(url.pathname);
    if (restore && method === 'POST') {
      restores.push(restore[1]!);
      if (options.restore) return reply(options.restore(restore[1]!));
      return send(503, { error: 'Live editing can’t take this change right now', code: 'BUSY' }, { 'Retry-After': '5' });
    }
    if (url.pathname === '/api/native-mentions/resolve' && method === 'POST' && options.resolveMentions) {
      let body: unknown = null;
      try { body = request.postDataJSON(); } catch { body = null; }
      return reply(await options.resolveMentions(body));
    }
    if (url.pathname === '/api/upload' && method === 'POST' && options.upload) return reply(options.upload(url));
    const file = /^\/api\/files\/([^/]+)$/.exec(url.pathname);
    if (file && method === 'GET' && options.file) {
      const result = await options.file(decodeURIComponent(file[1]!), request.headers() as Record<string, string>);
      return result ? reply(result) : route.abort('failed');
    }
    return route.abort();
  });
  const sockets = options.collab ? await playCollab(tab, options.collab) : [];
  await tab.goto(`${ORIGIN}${options.path ?? '/d/doc1'}`);
  await tab.evaluate((access: string) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
  }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
  if (options.sideMenu) await tab.evaluate(() => { (window as any).__deftSideMenu = true; });
  if (options.mountDrive) await tab.evaluate(() => { (window as any).__deftMountDrive = true; });
  if (options.outsideControl) await tab.evaluate(() => { (window as any).__deftOutsideControl = true; });
  await tab.addScriptTag({ content: js });
  if (options.ready !== null) await tab.getByText(options.ready ?? 'Ship the checkout redesign.').waitFor();
  return { tab, errors, restores, sockets, requests, externalRequests, versionReads, versionPaths };
}

const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

/** Whether an element sits inside the viewport's width. */
async function inside(tab: any, locator: any): Promise<boolean> {
  const box = await locator.boundingBox();
  const viewport = await tab.evaluate(() => window.innerWidth);
  return !!box && box.x >= 0 && box.x + box.width <= viewport + 0.5;
}

test('mounted: with live false, the page renders content_json read-only with no editor toolbar (390 px and 1280 px)', async () => {
  const browser = await launch();
  try {
    for (const width of [390, 1280]) {
      const { tab, errors } = await open(browser, width);
      await tab.getByText('Goals').waitFor();
      const editor = tab.locator('.ProseMirror');
      assert.equal(await editor.count(), 1, `${width}: one document body`);
      assert.equal(await editor.getAttribute('contenteditable'), 'false', `${width}: read-only`);
      assert.equal(await tab.locator('[data-testid="document-toolbar"]').count(), 0, `${width}: no editor toolbar`);
      await tab.getByText('Live editing is off. This is a read-only copy.').waitFor();
      await tab.getByText(/Edited 5m ago by Ana Rao/).waitFor();
      for (const name of ['History', 'Share', 'More actions']) {
        const button = tab.getByRole('button', { name });
        assert.equal(await inside(tab, button), true, `${width}: ${name} is on screen`);
      }
      const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `${width}: nothing past the viewport (overflow ${overflow}px)`);
      assert.deepEqual(errors, [], `${width}: no page errors`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('mounted: History lists the versions (side panel on a desktop, bottom sheet on a phone) and a busy restore says "Busy, try again"', async () => {
  const browser = await launch();
  try {
    for (const width of [1280, 390]) {
      // The versions differ from the document now (polish2 P6: a version the same as now has nothing to restore).
      const { tab, errors, restores } = await open(browser, width, {
        versionContent: { type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'b2' }, content: [{ type: 'text', text: 'Ship the old checkout.' }] }] },
      });
      await tab.getByRole('button', { name: 'History' }).click();
      const panel = width < 768 ? tab.getByRole('dialog') : tab.getByRole('complementary', { name: 'Document panel' });
      await panel.getByText('Sent to client, v2').waitFor();
      await panel.getByText('Automatic save').waitFor();
      assert.equal(await panel.getByText(/by Ana Rao/).count(), 2, `${width}: each version names who made it`);
      assert.equal(await inside(tab, panel), true, `${width}: the panel is on screen`);
      await panel.getByRole('button', { name: 'Restore Automatic save' }).click();
      // DOCS-UI U13: the confirm is a Callout with "Restore" and "Cancel".
      await panel.getByRole('button', { name: 'Restore', exact: true }).click();
      await panel.getByText('Busy, try again').waitFor();
      assert.deepEqual(restores, ['v-auto'], `${width}: one restore of the version chosen`);
      const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `${width}: nothing past the viewport (overflow ${overflow}px)`);
      assert.deepEqual(errors, [], `${width}: no page errors`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

// Q12 (QA, tablet): at 820 px a side column beside the rail left the text a few words wide, so Comments and History
// open as a sheet over the page there, as on a phone, and the text keeps its width. From 1024 px they are a column.
test('mounted: at a tablet width (820 px) History is a sheet and the text keeps its width; at 1280 px it stays a column', async () => {
  const browser = await launch();
  try {
    const tablet = await open(browser, 820, { height: 1180 });
    const before = (await tablet.tab.locator('.ProseMirror').boundingBox())!;
    await tablet.tab.getByRole('button', { name: 'History' }).click();
    await tablet.tab.getByRole('dialog', { name: 'History' }).waitFor();
    assert.equal(await tablet.tab.getByRole('complementary', { name: 'Document panel' }).count(), 0, 'no side column at 820 px');
    const after = (await tablet.tab.locator('.ProseMirror').boundingBox())!;
    assert.ok(after.width >= before.width - 1, `the text is as wide as before (${before.width} -> ${after.width})`);
    assert.ok(after.width >= 400, `a readable column (${after.width}px)`);
    assert.deepEqual(tablet.errors, []);
    await tablet.tab.close();
    const desktop = await open(browser, 1280);
    await desktop.tab.getByRole('button', { name: 'History' }).click();
    await desktop.tab.getByRole('complementary', { name: 'Document panel' }).waitFor();
    await desktop.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: a guest with edit has no History and never asks for the version list; a member with edit has it as today (390 px and 1280 px)', async () => {
  const browser = await launch();
  try {
    for (const width of [390, 1280]) {
      const guest = await open(browser, width, { viewerRole: 'guest' });
      await guest.tab.getByRole('button', { name: 'Share' }).waitFor();
      assert.equal(await guest.tab.getByRole('button', { name: 'History' }).count(), 0, `${width}: a guest with edit has no History`);
      await guest.tab.getByRole('button', { name: 'More actions' }).click();
      await guest.tab.getByRole('menuitem', { name: 'Copy link' }).waitFor();
      assert.equal(await guest.tab.getByRole('menuitem', { name: /History|Changes|Versions/ }).count(), 0, `${width}: no history item in the ⋯ menu`);
      await guest.tab.keyboard.press('Escape');
      assert.equal(await guest.tab.getByRole('tab', { name: /History|Changes/ }).count(), 0, `${width}: no History tab`);
      assert.deepEqual(guest.versionPaths, [], `${width}: the guest's page never asks for versions`);
      assert.deepEqual(guest.errors, [], `${width}: no page errors (guest)`);
      await guest.tab.close();

      const member = await open(browser, width);
      await member.tab.getByRole('button', { name: 'History' }).click();
      const panel = width < 768 ? member.tab.getByRole('dialog') : member.tab.getByRole('complementary', { name: 'Document panel' });
      await panel.getByText('Sent to client, v2').waitFor();
      assert.deepEqual(member.errors, [], `${width}: no page errors (member)`);
      await member.tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('mounted: a guest sees "A collaborator" in carets and avatars for someone they share no chat with, and the real name for someone they do', async () => {
  const browser = await launch();
  try {
    // Carets sit in the second paragraph, so their labels never split the first (the text the test waits for).
    const { doc, yTexts } = serverDoc(['Shared spec for the launch', 'Where the carets are: one, two, three, four, five']);
    const at = (index: number) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(yTexts[1]!, index));
    // Each send is a newer state with the carets one step on, as when people type.
    let clock = 0;
    const { tab, errors } = await open(browser, 1280, {
      document: { live: true, role: 'view', content_json: undefined },
      // The guest's members list holds only people they share a chat with.
      members: [{ id: 'viewer', name: 'Viewer', kind: 'human' }, { id: 'u-shared', name: 'Sam Lee', kind: 'human' }],
      collab: {
        mode: 'sync', doc, scope: 'readonly',
        awareness: () => {
          clock += 1;
          return [
            { clientId: 501, clock, state: { user: { id: 'u-shared', color: '#2563eb' }, cursor: { anchor: at(2 + clock), head: at(2 + clock) } } },
            { clientId: 502, clock, state: { user: { id: 'u-hidden', color: '#db2777' }, cursor: { anchor: at(8 + clock), head: at(8 + clock) } } },
          ];
        },
      },
      ready: 'Shared spec for the launch',
    });
    const avatars = tab.locator('[aria-label="People here now"] [title]');
    await tab.locator('[aria-label="People here now"] [title="A collaborator"]').waitFor();
    assert.deepEqual((await avatars.evaluateAll((els: Element[]) => els.map((el) => el.getAttribute('title')))).sort(), ['A collaborator', 'Sam Lee']);
    const carets = tab.locator('[data-document-caret]');
    await tab.locator('[data-document-caret]', { hasText: 'A collaborator' }).waitFor();
    assert.deepEqual((await carets.allTextContents()).sort(), ['A collaborator', 'Sam Lee']);
    assert.doesNotMatch(await tab.content(), /u-hidden/, 'a hidden person\'s id never reaches the page');
    // A viewer has no upload control (and no toolbar at all).
    assert.equal(await tab.locator('[data-testid="document-toolbar"]').count(), 0);
    assert.equal(await tab.getByRole('button', { name: 'Image' }).count(), 0);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted (final review I1): a faded caret label shows again when its person moves within the same paragraph', async () => {
  const browser = await launch();
  try {
    // The caret sits in the second paragraph and stays in it: ProseMirror keeps the same widget node for a move
    // inside one block (y-tiptap keys it by client id), so only a restart of the fade shows the label again.
    const { doc, yTexts } = serverDoc(['Shared spec for the launch', 'Where the caret is: one, two, three, four, five']);
    const at = (index: number) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(yTexts[1]!, index));
    let clock = 0;
    let index = 4;
    const states = () => [{ clientId: 501, clock, state: { user: { id: 'u-shared', color: '#2563eb' }, cursor: { anchor: at(index), head: at(index) } } }];
    const { tab, errors, sockets } = await open(browser, 1280, {
      document: { live: true, content_json: undefined },
      members: [{ id: 'viewer', name: 'Viewer', kind: 'human' }, { id: 'u-shared', name: 'Sam Lee', kind: 'human' }],
      // The harness re-sends this a few times as the editor comes up: the same place each time, so no move.
      collab: { mode: 'sync', doc, awareness: () => { clock += 1; return states(); } },
      ready: 'Shared spec for the launch',
      motion: 'no-preference',
    });
    const opacity = () => tab.evaluate(() => {
      const label = document.querySelector('[data-document-caret] .deft-caret-label');
      return label ? getComputedStyle(label).opacity : null;
    });
    await tab.locator('[data-document-caret]', { hasText: 'Sam Lee' }).waitFor();
    // The label fades 3.4 s after the caret's last move.
    await tab.waitForFunction(() => {
      const label = document.querySelector('[data-document-caret] .deft-caret-label');
      return label !== null && getComputedStyle(label).opacity === '0';
    }, null, { timeout: 9000 });
    const before = await tab.locator('[data-document-caret]').evaluate((el: Element) => el.closest('p')?.textContent ?? '');
    assert.match(before, /four, five$/, 'the caret is in the second paragraph');

    // Sam moves within the same paragraph: the label shows again at once.
    clock += 1;
    index = 12;
    sockets[0].send(frames.awareness('doc:doc1', states()));
    await tab.waitForFunction(() => {
      const label = document.querySelector('[data-document-caret] .deft-caret-label');
      return label !== null && getComputedStyle(label).opacity === '1';
    }, null, { timeout: 1500 });
    const after = await tab.locator('[data-document-caret]').evaluate((el: Element) => el.closest('p')?.textContent ?? '');
    assert.match(after, /four, five$/, 'still the same paragraph');
    assert.equal(await opacity(), '1');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: a 403 or 404 on the read-only copy ends the page: nothing cached stays and the live session closes', async () => {
  const browser = await launch();
  try {
    for (const status of [403, 404]) {
      let lost = false;
      const { tab, sockets } = await open(browser, 390, {
        document: { live: true, content_json: undefined },
        collab: { mode: 'close', code: 4503, reason: 'paused' },
        content: () => (lost ? { status, body: { error: 'Document not found', code: 'NOT_FOUND' } } : { status: 200, body: { document: { ...DOCUMENT, live: true } } }),
      });
      await tab.getByText('This workspace is paused.').waitFor();
      lost = true;
      // SWR 2.5 re-reads on focus only 5 s after a key mounts (focusThrottleInterval).
      await tab.waitForTimeout(5500);
      await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
      await tab.getByText('You don\'t have access to this document').waitFor();
      assert.equal(await tab.getByText('Ship the checkout redesign.').count(), 0, `${status}: the cached copy is gone`);
      assert.equal(await tab.locator('.ProseMirror').count(), 0, `${status}: no document body`);
      assert.equal(await tab.getByRole('button', { name: 'History' }).count(), 0, `${status}: no header actions`);
      assert.equal(sockets.length, 1, `${status}: no further live connection`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('mounted: a link shown to copy by hand goes when the document may not be opened any more', async () => {
  const browser = await launch();
  try {
    let lost = false;
    const { tab } = await open(browser, 1280, {
      document: { live: true, content_json: undefined },
      collab: { mode: 'close', code: 4503, reason: 'paused' },
      content: () => (lost ? { status: 403, body: { error: 'Document not found', code: 'NOT_FOUND' } } : { status: 200, body: { document: { ...DOCUMENT, live: true } } }),
    });
    await tab.getByText('This workspace is paused.').waitFor();
    await tab.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: undefined }); document.execCommand = () => false; });
    await tab.waitForTimeout(5500);
    await tab.getByRole('button', { name: 'More actions' }).click();
    await tab.getByRole('menuitem', { name: 'Copy link' }).click();
    const byHand = tab.getByRole('dialog', { name: 'Couldn’t copy' });
    await byHand.waitFor();
    lost = true;
    await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
    await byHand.waitFor({ state: 'detached' });
    await tab.getByText('You don\'t have access to this document').waitFor();
  } finally {
    await browser.close();
  }
});

test('mounted: an editor uploads images with POST /api/upload?document_id= from the toolbar and by pasting', async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('Spec with pictures');
    const uploads: string[] = [];
    const { tab, errors } = await open(browser, 1280, {
      document: { live: true, content_json: undefined },
      collab: { mode: 'sync', doc },
      upload: (url) => {
        uploads.push(url.search);
        const id = `f-up-${uploads.length}`;
        return { status: 201, body: { id, name: 'chart.png', type: 'image/png', size: PNG.length, url: `/api/files/${id}` } };
      },
      file: () => ({ status: 200, bytes: PNG }),
      ready: 'Spec with pictures',
    });
    await tab.getByText('Spec with pictures').click();
    const chooser = tab.waitForEvent('filechooser');
    await tab.getByRole('button', { name: 'Image' }).click();
    await (await chooser).setFiles({ name: 'chart.png', mimeType: 'image/png', buffer: PNG });
    await tab.locator('[data-document-image] img').first().waitFor();
    await tab.evaluate((bytes: number[]) => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array(bytes)], 'pasted.png', { type: 'image/png' }));
      document.querySelector('.ProseMirror')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, [...PNG]);
    await tab.waitForFunction(() => document.querySelectorAll('[data-document-image] img').length === 2);
    assert.deepEqual(uploads, ['?document_id=doc1', '?document_id=doc1'], 'each upload names the document');
    // The images went into the shared document, by file id.
    const imageIds = () => (doc.getXmlFragment('default').toArray() as Y.XmlElement[])
      .filter((node) => node.nodeName === 'image').map((node) => node.getAttribute('fileId')).sort();
    for (let waited = 0; waited < 3000 && imageIds().length < 2; waited += 50) await tab.waitForTimeout(50);
    assert.deepEqual(imageIds(), ['f-up-1', 'f-up-2']);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: a new image that answers 404 shows "Image unavailable. Retrying…", then appears when the document updates and the file answers', async () => {
  const browser = await launch();
  try {
    const { doc, fragment } = serverDoc('Spec with a fresh chart', 'f-new');
    let ready = false;
    const fetches: number[] = [];
    const { tab, errors } = await open(browser, 1280, {
      document: { live: true, role: 'view', content_json: undefined },
      collab: { mode: 'sync', doc, scope: 'readonly' },
      file: () => { fetches.push(ready ? 200 : 404); return ready ? { status: 200, bytes: PNG } : { status: 404, body: { error: 'File not found', code: 'NOT_FOUND' } }; },
      ready: 'Spec with a fresh chart',
    });
    await tab.getByText('Image unavailable. Retrying…').waitFor();
    assert.equal(await tab.getByText('Image not available').count(), 0, 'a 404 is not taken as broken at once');
    // The store confirms the image; the next change to the document brings the retry.
    ready = true;
    const later = new Y.XmlElement('paragraph');
    const text = new Y.XmlText();
    text.insert(0, 'A later edit');
    later.insert(0, [text]);
    fragment.insert(fragment.length, [later]);
    await tab.getByText('A later edit').waitFor();
    await tab.locator('[data-document-image] img').waitFor({ timeout: 2500 });
    assert.equal(await tab.getByText('Image unavailable. Retrying…').count(), 0);
    assert.ok(fetches[0] === 404 && fetches[fetches.length - 1] === 200, `fetches: ${fetches.join(', ')}`);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: document changes every 300 ms while a new image keeps answering 404 stay within the retry backoff', async () => {
  const browser = await launch();
  try {
    const { doc, yTexts } = serverDoc('Spec with a chart nobody can load yet', 'f-gone');
    const requests: number[] = [];
    const { tab, errors } = await open(browser, 1280, {
      document: { live: true, role: 'view', content_json: undefined },
      collab: { mode: 'sync', doc, scope: 'readonly' },
      file: () => { requests.push(Date.now()); return { status: 404, body: { error: 'File not found', code: 'NOT_FOUND' } }; },
      ready: 'Spec with a chart nobody can load yet',
    });
    await tab.getByText('Image unavailable. Retrying…').waitFor();
    // Someone types: a change every 300 ms for about 6.6 s, each one reaching the viewer.
    for (let i = 0; i < 22; i += 1) {
      yTexts[0]!.insert(yTexts[0]!.length, '.');
      await tab.waitForTimeout(300);
    }
    const first = requests[0]!;
    const at = requests.map((t) => t - first);
    const gaps = requests.slice(1).map((t, i) => t - requests[i]!);
    // The steps are 1.5 s, 3 s, 6 s (the least time between two requests): over ~6.6 s that is
    // requests at about 0, 1.5 and 4.5 s. Without the shared backoff it was one every ~300 ms.
    assert.ok(requests.length >= 2 && requests.length <= 4, `requests at ${at.join(', ')} ms`);
    assert.ok(gaps.every((gap) => gap >= 1_400), `no two requests closer than the first step: gaps ${gaps.join(', ')} ms`);
    // A change brings a retry forward once its step has passed: the second came at the first step, before the 3 s timer.
    assert.ok(gaps[0]! < 2_800, `the second request came after ${gaps[0]} ms`);
    assert.equal(await tab.getByText('Image not available').count(), 0, 'still waiting within the 90 s');
    await tab.getByText('Image unavailable. Retrying…').waitFor();
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

/** The fake clock's start: any fixed time works; the tests measure from the first 404. */
const CLOCK_START = new Date('2026-11-27T09:00:00Z');

/**
 * Opens the page with the browser clock installed (Playwright fakes Date and
 * timers) at CLOCK_START before navigating; time flows while the page loads.
 * The page notes, in fake time, when the first image request answered 404.
 * Once "Image unavailable. Retrying…" shows, the clock is paused a little ahead of the
 * page's current fake time, read inside the page (never at a time that may
 * already have passed, however slow the runner). From then on time moves only
 * through `advance(until)`, which runs the fake clock a second at a time to
 * `until` ms after the first 404, letting the real file responses land
 * between steps.
 */
test('mounted: a long editable title measures itself again when its font arrives late', async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('Body text');
    const { tab, errors } = await open(browser, 1280, {
      document: { live: true, content_json: undefined, title: 'A long title that fills its lines almost to the edge '.repeat(5).trim() },
      collab: { mode: 'sync', doc },
      ready: 'Body text',
    });
    const field = tab.getByRole('textbox', { name: 'Document title' });
    const before = await field.evaluate((el: HTMLElement) => ({ needs: el.scrollHeight, has: el.clientHeight }));
    assert.ok(before.needs <= before.has + 1, JSON.stringify(before));
    // A much wider face under the title font's name, so every line breaks elsewhere once it is there.
    const wide = readFileSync(path.join(web, 'node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2'));
    await tab.route('**/late-title.woff2', (route: any) => route.fulfill({ contentType: 'font/woff2', body: wide }));
    await tab.addStyleTag({ content: "@font-face { font-family: 'Literata Variable'; src: url('/late-title.woff2') format('woff2'); }" });
    await tab.waitForFunction((height: number) => {
      const el = document.querySelector('textarea[aria-label="Document title"]')!;
      return el.clientHeight > height && el.scrollHeight <= el.clientHeight + 1;
    }, before.has);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

async function openWithClock(browser: any, text: string) {
  const { doc } = serverDoc(text, 'f-never');
  let requests = 0;
  const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
  await context.clock.install({ time: CLOCK_START });
  await context.addInitScript(() => {
    const realFetch = window.fetch.bind(window);
    window.fetch = async (...args: Parameters<typeof fetch>) => {
      const response = await realFetch(...args);
      const url = String(args[0] instanceof Request ? args[0].url : args[0]);
      const w = window as unknown as { __first404At?: number };
      if (url.includes('/api/files/') && response.status === 404 && w.__first404At === undefined) w.__first404At = Date.now();
      return response;
    };
  });
  const opened = await open({ newPage: () => context.newPage() }, 1280, {
    document: { live: true, role: 'view', content_json: undefined },
    collab: { mode: 'sync', doc, scope: 'readonly' },
    file: () => { requests += 1; return { status: 404, body: { error: 'File not found', code: 'NOT_FOUND' } }; },
    ready: text,
  });
  const { tab } = opened;
  await tab.locator('[data-document-image] [role="status"]').filter({ hasText: /Image/ }).waitFor();
  // Pause ahead of the page's own clock; if the runner was slower than the lead, read the clock again and lead further.
  for (let lead = 250; ; lead *= 2) {
    const now = await tab.evaluate(() => Date.now());
    try {
      await tab.clock.pauseAt(now + lead);
      break;
    } catch (error) {
      if (!/past/i.test(String(error)) || lead >= 32_000) throw error;
    }
  }
  const first404At = await tab.evaluate(() => (window as unknown as { __first404At?: number }).__first404At);
  assert.equal(typeof first404At, 'number', 'the first 404 was seen in the page');
  let elapsed = (await tab.evaluate(() => Date.now())) - first404At!;
  assert.ok(elapsed >= 0 && elapsed < 60_000, `paused ${elapsed} ms after the first 404`);
  /** Runs the fake clock until `until` ms after the first 404. */
  const advance = async (until: number) => {
    while (elapsed < until) {
      const step = Math.min(1_000, until - elapsed);
      await tab.clock.runFor(step);
      elapsed += step;
      await tab.waitForTimeout(15);
    }
  };
  return { ...opened, context, advance, requests: () => requests };
}

test('mounted: a document change at 89 s doesn\'t keep a missing image waiting past the 90 s bound (fake clock)', async () => {
  const browser = await launch();
  try {
    const { tab, context, errors, advance, requests } = await openWithClock(browser, 'Spec whose chart never arrives');
    await advance(89_000);
    await tab.evaluate(() => window.dispatchEvent(new CustomEvent('deft:document-updated', { detail: { id: 'doc1' } })));
    await advance(89_500);
    assert.equal(await tab.getByText('Image unavailable. Retrying…').count(), 1, 'still waiting just before the bound');
    const beforeBound = requests();
    await advance(91_000);
    await tab.getByText('Image not available').waitFor({ timeout: 2_000 });
    assert.equal(await tab.getByText('Image unavailable. Retrying…').count(), 0);
    await advance(150_000);
    assert.equal(requests(), beforeBound, `no request after 89.5 s (${requests() - beforeBound} more)`);
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

test('mounted: with no document changes, a missing image is given up on by 90 s and nothing is fetched after (fake clock)', async () => {
  const browser = await launch();
  try {
    const { tab, context, errors, advance, requests } = await openWithClock(browser, 'Spec with a quiet missing chart');
    await advance(6_000);
    assert.equal(await tab.getByRole('status', { name: 'Image unavailable. Retrying…' }).count(), 1);
    await advance(89_500);
    assert.equal(await tab.getByText('Image unavailable. Retrying…').count(), 1, 'still waiting just before the bound');
    const beforeBound = requests();
    assert.ok(beforeBound >= 2, `it did try again meanwhile (${beforeBound} requests)`);
    await advance(90_500);
    await tab.getByText('Image not available').waitFor({ timeout: 2_000 });
    await advance(150_000);
    assert.equal(requests(), beforeBound, `no request after 89.5 s (${requests() - beforeBound} more)`);
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

test('mounted: while the workspace is paused the title can\'t be edited, and the share dialog says which later pages need a fresh share', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, 1280, {
      document: { live: true, content_json: undefined },
      collab: { mode: 'close', code: 4503, reason: 'paused' },
      content: () => ({ status: 200, body: { document: { ...DOCUMENT, live: true } } }),
    });
    await tab.getByText('This workspace is paused.').waitFor();
    assert.equal(await tab.getByLabel('Document title').count(), 0, 'no title field while paused');
    await tab.getByRole('heading', { name: 'Launch spec' }).waitFor();
    await tab.getByRole('button', { name: 'Share' }).click();
    const dialog = tab.getByRole('dialog');
    // The note sits behind "How this works" (U8): act first, read after.
    const how = dialog.getByRole('button', { name: 'How this works' });
    await how.waitFor();
    assert.equal(await how.getAttribute('aria-expanded'), 'false');
    assert.equal(await dialog.getByText(/A page moved under this one later doesn’t get them/).count(), 0, 'the note is closed at first');
    await how.click();
    assert.equal(await how.getAttribute('aria-expanded'), 'true');
    // Created sub-pages copy the page's shares (F5/F9, tested in document-shares-http-db); pages moved in later don't.
    await dialog.getByText(/A page moved under this one later doesn’t get them/).waitFor();
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

/** Opens the Share dialog from the header and waits for its general-access row. */
async function openShare(tab: any, line1: string) {
  await tab.getByRole('button', { name: 'Share', exact: true }).click();
  const dialog = tab.getByRole('dialog');
  await dialog.getByText(line1, { exact: true }).waitFor();
  // AppDialog focuses the first control on the next frame. Let it finish before moving focus to a role picker.
  await dialog.locator('[role="combobox"]:focus').waitFor();
  return dialog;
}

/** Waits until `check` holds, polling the test's own state. */
async function until(check: () => boolean, what: string, timeout = 4000) {
  for (let waited = 0; !check(); waited += 50) {
    if (waited >= timeout) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('mounted: the Share dialog shows general access, changes a role by keyboard, removes access, copies the link and closes with Done', async () => {
  const browser = await launch();
  try {
    const { tab, errors, requests } = await open(browser, 1280, { shares: SHARES, permissions: ['clipboard-read', 'clipboard-write'] });
    const dialog = await openShare(tab, 'Everyone in Acme');
    // (a) The open drive's general access, from the redacted document.drive and the viewer's /api/drives row.
    await dialog.getByText('Through the Engineering drive · guests aren\'t included', { exact: true }).waitFor();
    await dialog.getByRole('heading', { name: 'Who has access' }).waitFor();
    // The dialog's heading carries the full title as its tooltip.
    assert.equal(await dialog.getByRole('heading', { level: 2 }).getAttribute('title'), 'Launch spec');
    await dialog.getByText('Shared by Viewer · 2d ago').waitFor();
    await dialog.getByText('A chat', { exact: true }).waitFor();
    // (b) No native select, and no checkbox that isn't the visually hidden input behind Checkbox.
    assert.equal(await dialog.locator('select').count(), 0, 'no native select');
    assert.equal(await dialog.locator('input[type=checkbox]:not(.sr-only)').count(), 0, 'no unstyled checkbox');
    assert.equal(await dialog.locator('input[type=checkbox].sr-only').count(), 1, 'the "Include sub-pages" checkbox is there');

    // (c) Keyboard: focus Ana's role picker, Enter, ArrowDown to "Can edit", Enter.
    const anaRole = dialog.getByRole('button', { name: 'Role for Ana Rao' });
    await anaRole.focus();
    await tab.keyboard.press('Enter');
    await tab.locator('[role="menuitemradio"]:focus').waitFor();
    for (let i = 0; i < 6; i += 1) {
      const focused = await tab.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
      if (focused === 'Can edit') break;
      await tab.keyboard.press('ArrowDown');
    }
    assert.equal(await tab.evaluate(() => document.activeElement?.textContent?.trim()), 'Can edit');
    await tab.keyboard.press('Enter');
    await until(() => requests.some((r) => r.method === 'PATCH'), 'the PATCH');
    const patch = requests.find((r) => r.method === 'PATCH')!;
    assert.equal(patch.path, '/api/documents/doc1/shares/s-ana');
    assert.equal((patch.body as { role?: string }).role, 'edit');
    await dialog.getByText(/Ana Rao now has “Can edit” here\./).waitFor();

    // Escape with a role menu open closes only the menu (nested overlays): the dialog stays, focus is back on the picker.
    await anaRole.click();
    await tab.getByRole('menu').waitFor();
    await tab.keyboard.press('Escape');
    await tab.getByRole('menu').waitFor({ state: 'hidden' });
    assert.equal(await tab.getByRole('dialog').count(), 1, 'Escape in the menu leaves the Share dialog open');
    await tab.waitForFunction(() => document.activeElement?.getAttribute('aria-label')?.startsWith('Role for Ana Rao: '));

    // (d) The trailing "Remove access" in the role menu removes the share.
    await anaRole.click();
    await tab.getByRole('menuitem', { name: 'Remove access' }).click();
    await until(() => requests.some((r) => r.method === 'DELETE'), 'the DELETE');
    assert.equal(requests.find((r) => r.method === 'DELETE')!.path, '/api/documents/doc1/shares/s-ana');
    await dialog.getByText('Removed Ana Rao.').waitFor();

    // (e) Copy link writes the document's URL; the button says so for a moment, and the status line too.
    await dialog.getByRole('button', { name: 'Copy link' }).click();
    await dialog.getByRole('button', { name: 'Link copied' }).waitFor();
    await dialog.getByRole('status').getByText('Link copied.').waitFor();
    assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), `${ORIGIN}/d/doc1`);
    // Polish2 P5: one visible confirmation (the button); the status line is for screen readers only, so "Link copied"
    // shows once on screen.
    const status = dialog.getByRole('status');
    assert.equal(await status.evaluate((el: HTMLElement) => {
      const box = el.getBoundingClientRect();
      return box.width <= 1 && box.height <= 1;
    }), true, 'the status line takes no space on screen');
    assert.equal(await dialog.evaluate((el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('*'))
      .filter((node) => /Link copied/.test(Array.from(node.childNodes).filter((child) => child.nodeType === 3).map((child) => child.textContent).join(''))
        && node.getBoundingClientRect().width > 1).length), 1,
    '"Link copied" shows once');

    // (f) Done closes the dialog, and focus goes back to the Share button.
    await dialog.getByRole('button', { name: 'Done' }).click();
    await tab.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(await tab.getByRole('button', { name: 'Share', exact: true }).evaluate((el: Element) => el === document.activeElement), true, 'focus is back on Share');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

/** Opens a share's role menu by keyboard and presses Enter on the item named `item`. */
async function chooseByKeyboard(tab: any, picker: any, item: string) {
  await picker.focus();
  await tab.keyboard.press('Enter');
  await tab.locator('[role="menu"] button:focus').waitFor();
  for (let i = 0; i < 8; i += 1) {
    if (await tab.evaluate(() => document.activeElement?.textContent?.trim() ?? '') === item) break;
    await tab.keyboard.press('ArrowDown');
  }
  assert.equal(await tab.evaluate(() => document.activeElement?.textContent?.trim()), item);
  await tab.keyboard.press('Enter');
}

const focusedLabel = (tab: any) => tab.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim() ?? '');

test('mounted: keyboard focus survives slow share changes: the same picker after a role change, the next row after a removal, the heading after the last', async () => {
  const browser = await launch();
  try {
    const { tab, errors, requests } = await open(browser, 1280, { shares: SHARES, writeDelay: 900 });
    const dialog = await openShare(tab, 'Everyone in Acme');
    const anaRole = dialog.getByRole('button', { name: 'Role for Ana Rao' });
    await anaRole.waitFor();

    // A slow PATCH: the picker is disabled meanwhile; once it answers, focus is back on it.
    await chooseByKeyboard(tab, anaRole, 'Can edit');
    await until(() => requests.some((r) => r.method === 'PATCH'), 'the PATCH');
    assert.equal(await anaRole.isDisabled(), true, 'the picker waits while the change is sent');
    await dialog.getByText('Ana Rao now has “Can edit” here.').waitFor();
    await tab.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Role for Ana Rao: Can edit');
    assert.equal((await anaRole.textContent()).trim(), 'Can edit', 'the re-read shows the new role');

    // A slow DELETE whose re-read drops the row: focus moves to the next row's picker.
    await chooseByKeyboard(tab, anaRole, 'Remove access');
    await until(() => requests.some((r) => r.method === 'DELETE'), 'the DELETE');
    await dialog.getByText('Removed Ana Rao.').waitFor();
    await anaRole.waitFor({ state: 'detached' });
    await tab.waitForFunction(() => document.activeElement?.getAttribute('aria-label')?.startsWith('Role for A chat: '));

    // Removing the last share: focus goes to the "Who has access" heading, inside the dialog.
    await chooseByKeyboard(tab, dialog.getByRole('button', { name: 'Role for A chat' }), 'Remove access');
    await dialog.getByText('Not shared beyond the drive yet.').waitFor();
    await tab.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Who has access');
    assert.equal(await dialog.evaluate((el: Element) => el.contains(document.activeElement)), true, 'focus stays in the dialog');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: a share change leaves focus alone when the user moved it during the write', async () => {
  const browser = await launch();
  try {
    const { tab, errors, requests } = await open(browser, 1280, { shares: SHARES, writeDelay: 900 });
    const dialog = await openShare(tab, 'Everyone in Acme');
    const anaRole = dialog.getByRole('button', { name: 'Role for Ana Rao' });
    await chooseByKeyboard(tab, anaRole, 'Can edit');
    await until(() => requests.some((r) => r.method === 'PATCH'), 'the PATCH');
    await dialog.getByRole('button', { name: 'How this works' }).focus();
    await dialog.getByText('Ana Rao now has “Can edit” here.').waitFor();
    await tab.waitForTimeout(300);
    assert.equal(await focusedLabel(tab), 'How this works');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: a private drive\'s member names reach only someone with full access, and only after "Show members" (C4)', async () => {
  const browser = await launch();
  const PRIVATE = { id: 'd2', name: 'Design', kind: 'private' };
  const membersRead = (requests: Array<{ path: string }>) => requests.filter((r) => r.path === '/api/drives/d2/members').length;
  try {
    // (g) The viewer can edit the drive: no names, no Manage, and no request to /members all test long.
    {
      const { tab, errors, requests } = await open(browser, 1280, {
        document: { drive: PRIVATE }, shares: SHARES, drives: [driveRow({ id: 'd2', name: 'Design', kind: 'private', role: 'edit', default_role: null })],
      });
      const dialog = await openShare(tab, 'Members of Design');
      await dialog.getByText('Through the drive', { exact: true }).waitFor();
      await until(() => requests.some((r) => r.path === '/api/drives'), 'the drives list');
      await tab.waitForTimeout(600);
      assert.equal(await dialog.getByRole('button', { name: /Show members/ }).count(), 0, 'no members disclosure');
      assert.equal(await dialog.getByRole('link', { name: 'Manage' }).count(), 0, 'no Manage link');
      const text = await dialog.textContent();
      for (const name of ['Priya Kaur', 'Omar Haddad']) assert.ok(!text.includes(name), `no "${name}"`);
      await dialog.getByRole('button', { name: 'Done' }).click();
      await tab.waitForTimeout(300);
      assert.equal(membersRead(requests), 0, 'GET /api/drives/d2/members is never called');
      assert.doesNotMatch(await tab.content(), /Priya Kaur|Omar Haddad/);
      assert.deepEqual(errors, []);
      await tab.close();
    }
    // (h) Full access: the request happens only once "Show members" is opened, then the names show.
    {
      const { tab, errors, requests } = await open(browser, 1280, {
        document: { drive: PRIVATE }, shares: SHARES, drives: [driveRow({ id: 'd2', name: 'Design', kind: 'private', role: 'full', default_role: null, is_member: true })],
      });
      const dialog = await openShare(tab, 'Members of Design');
      const show = dialog.getByRole('button', { name: /^Show members/ });
      await show.waitFor();
      assert.equal(await dialog.getByRole('link', { name: 'Manage' }).getAttribute('href'), '/drive/d2?tab=members');
      await tab.waitForTimeout(600);
      assert.equal(membersRead(requests), 0, 'not read before the disclosure opens');
      assert.ok(!(await dialog.textContent()).includes('Priya Kaur'));
      assert.equal(await show.getAttribute('aria-expanded'), 'false');
      await show.click();
      await dialog.getByText('Priya Kaur').waitFor();
      await dialog.getByText('Omar Haddad').waitFor();
      await dialog.getByRole('button', { name: 'Show members (2)' }).waitFor();
      assert.equal(await show.getAttribute('aria-expanded'), 'true');
      assert.equal(membersRead(requests), 1, 'read once, after the click');
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('mounted: at 390×844 with touch the Share dialog has no sideways scroll and every target is at least 44×44', async () => {
  const browser = await launch();
  try {
    // A private drive with full access, so the members disclosure and the Manage link are measured too.
    const { tab, errors } = await open(browser, 390, {
      height: 844, touch: true, shares: SHARES,
      document: { drive: { id: 'd2', name: 'Design', kind: 'private' } },
      drives: [driveRow({ id: 'd2', name: 'Design', kind: 'private', role: 'full', default_role: null })],
    });
    const dialog = await openShare(tab, 'Members of Design');
    await dialog.getByRole('button', { name: /^Show members/ }).waitFor();
    await dialog.getByRole('button', { name: 'Role for Ana Rao' }).waitFor();
    const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `nothing past the viewport (overflow ${overflow}px)`);
    const panel = await dialog.boundingBox();
    assert.ok(panel && panel.x >= 0 && panel.x + panel.width <= 390.5, 'the dialog is inside the viewport');
    // Nor does anything inside the dialog scroll sideways.
    const sideways = await dialog.evaluate((el: Element) => [el, ...el.querySelectorAll('*')]
      .filter((node) => ['auto', 'scroll'].includes(getComputedStyle(node).overflowX) && node.scrollWidth > node.clientWidth + 1)
      .map((node) => `${node.tagName.toLowerCase()}.${(node.getAttribute('class') ?? '').split(' ').slice(0, 3).join('.')}`));
    assert.deepEqual(sideways, [], 'no sideways scroll inside the dialog');
    const targets = [
      ...(await dialog.locator('button, a[href]').all()),
      dialog.locator('label', { hasText: 'Include sub-pages' }),
    ];
    assert.ok(targets.length >= 8, `targets measured: ${targets.length}`);
    for (const target of targets) {
      const box = await tapSize(target);
      const name = ((await target.getAttribute('aria-label')) ?? (await target.textContent()) ?? '').trim();
      assert.ok(box, `${name}: on screen`);
      assert.ok(box.width >= 44 - 0.5 && box.height >= 44 - 0.5, `${name}: ${box.width}×${box.height}`);
    }
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

// --- DOCS-UI U13 (design 3.2 and 3.6): the History panel, the page's states and the phone header ---

/** The History panel, opened from the header: a side panel at 1280 px. */
async function openHistory(tab: any) {
  await tab.getByRole('button', { name: 'History' }).click();
  return tab.getByRole('complementary', { name: 'Document panel' });
}

test('U13 (a): the panel\'s tab reads "History"', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, 1280);
    const panel = await openHistory(tab);
    const history = panel.getByRole('tab', { name: 'History' });
    await history.waitFor();
    assert.equal(await history.getAttribute('aria-selected'), 'true');
    assert.equal(await panel.getByRole('tab', { name: 'Changes' }).count(), 0, 'no "Changes" panel tab');
    assert.equal(await panel.getByRole('tabpanel', { name: 'History' }).count(), 1);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('U13 (b): View opens "Changes" (selected): "No changes since this version." when equal; changed blocks otherwise; "Full text" is the preview', async () => {
  const browser = await launch();
  try {
    {
      const { tab, errors, requests } = await open(browser, 1280);
      const panel = await openHistory(tab);
      await panel.getByRole('button', { name: 'View Sent to client, v2' }).click();
      const changes = panel.getByRole('tab', { name: 'Changes' });
      await changes.waitFor();
      assert.equal(await changes.getAttribute('aria-selected'), 'true', 'Changes is the default');
      assert.equal(await panel.getByRole('tab', { name: 'Full text' }).getAttribute('aria-selected'), 'false');
      await panel.getByText('No changes since this version.').waitFor();
      assert.ok(requests.some((r) => r.method === 'GET' && r.path === '/api/documents/doc1/versions/v-named'), 'the version is read');
      await panel.getByRole('tab', { name: 'Full text' }).click();
      assert.equal(await panel.getByRole('tab', { name: 'Full text' }).getAttribute('aria-selected'), 'true');
      await panel.getByText('Ship the checkout redesign.').waitFor();
      assert.equal(await panel.getByText('No changes since this version.').count(), 0);
      assert.deepEqual(errors, []);
      await tab.close();
    }
    {
      // The version said something else in b2 and had a block since removed.
      const { tab, errors } = await open(browser, 1280, {
        versionContent: {
          type: 'doc',
          content: [
            { type: 'heading', attrs: { id: 'b1', level: 2 }, content: [{ type: 'text', text: 'Goals' }] },
            { type: 'paragraph', attrs: { id: 'b0' }, content: [{ type: 'text', text: 'A paragraph since removed.' }] },
            { type: 'paragraph', attrs: { id: 'b2' }, content: [{ type: 'text', text: 'Ship the old checkout.' }] },
          ],
        },
      });
      const panel = await openHistory(tab);
      await panel.getByRole('button', { name: 'View Sent to client, v2' }).click();
      await panel.getByText('A paragraph since removed.').waitFor();
      await panel.getByText('Ship the old checkout.').waitFor();
      await panel.getByText('Removed', { exact: true }).waitFor();
      assert.equal(await panel.getByText('No changes since this version.').count(), 0);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish2 P6 (visual review, ui-V10-1280-dark.png, ui-V10-390-light.png): Restore isn't offered on a version
// the same as the current text (the open comparison says so; a closed one is checked when Restore is pressed); the
// desktop panel fills the height; the phone sheet is titled "History", not "Document panel".
test('polish2 P6: no Restore on a version the same as now; the panel fills the height; the phone sheet reads "History"', async () => {
  const browser = await launch();
  try {
    {
      // The layout gives the page a definite height (app layout: a block of flex-1 height); the harness stands in for it.
      const { tab, errors } = await open(browser, 1280);
      await tab.addStyleTag({ content: '#root { height: 100vh; }' });
      const panel = await openHistory(tab);
      await panel.getByRole('tab', { name: 'History' }).waitFor();
      const box = (await panel.boundingBox())!;
      assert.ok(box.y + box.height >= 800 - 1, `the panel reaches the bottom (${JSON.stringify(box)})`);
      // The versions all match the document (the harness's default): the open one offers no Restore.
      await panel.getByRole('button', { name: 'View Sent to client, v2' }).click();
      await panel.getByText('No changes since this version.').waitFor();
      // Polish3 r2: readable status text, not a (faded) disabled button.
      const same = panel.locator('[data-same-as-current="Sent to client, v2"]');
      await same.waitFor();
      assert.equal(await same.evaluate((el: HTMLElement): string => el.tagName), 'SPAN');
      assert.equal((await same.textContent())?.replace(/\s+/g, ' ').trim(), 'Same as current');
      await panel.getByRole('note', { name: 'Same as current: Sent to client, v2' }).waitFor();
      assert.equal(await panel.getByRole('button', { name: 'Restore Sent to client, v2' }).count(), 0);
      // A closed version (polish3 D7: checked when the list loads) says it is the same too, with no Restore.
      await tab.waitForFunction(() => document.querySelectorAll('[data-same-as-current]').length === 2);
      assert.equal(await panel.getByRole('button', { name: /^Restore / }).count(), 0);
      assert.deepEqual(errors, []);
      await tab.close();
    }
    {
      // A version that differs still asks to restore it.
      const { tab, errors } = await open(browser, 1280, {
        versionContent: { type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'b2' }, content: [{ type: 'text', text: 'Ship the old checkout.' }] }] },
      });
      const panel = await openHistory(tab);
      await panel.getByRole('button', { name: 'Restore Sent to client, v2' }).click();
      const confirm = panel.locator('[data-restore-confirm]');
      await confirm.getByRole('button', { name: 'Restore', exact: true }).waitFor();
      await confirm.getByText('Restore this version? The current text is saved as a version first.').waitFor();
      assert.deepEqual(errors, []);
      await tab.close();
    }
    {
      const { tab, errors } = await open(browser, 390, { height: 844, touch: true });
      await tab.getByRole('button', { name: 'History' }).click();
      const sheet = tab.getByRole('dialog', { name: 'History' });
      await sheet.waitFor();
      assert.equal(await tab.getByRole('dialog', { name: 'Document panel' }).count(), 0);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

// Polish2 fix round 1 (review I3, M1): whether a version is the same as now is ordered, full-content equality, apart from
// the block-by-block display diff: a reordering, or a block without an id, still differs. While that check runs,
// Restore is unavailable ("Checking…"). Fix round 2: if it fails, the confirm says so with "Try again", and Restore stays
// unavailable until a check succeeds.
test('polish2 r1 (I3, M1; r2 M1): Restore follows ordered full-content equality; it waits for the check, and a failed check keeps it unavailable until a retry succeeds', async () => {
  const browser = await launch();
  const [goals, ship] = CONTENT.content;
  const withoutIds = (block: any) => ({ ...block, attrs: Object.fromEntries(Object.entries(block.attrs).filter(([key]) => key !== 'id')) });
  try {
    // A reordering: the display diff has nothing to show, but the version differs, so it can be restored.
    {
      const { tab, errors } = await open(browser, 1280, { versionContent: { type: 'doc', content: [ship, goals] } });
      const panel = await openHistory(tab);
      await panel.getByRole('button', { name: 'View Sent to client, v2' }).click();
      await panel.getByRole('tab', { name: 'Changes' }).waitFor();
      await tab.waitForTimeout(300);
      assert.equal(await panel.locator('[data-same-as-current]').count(), 0, 'reordered: not the same');
      await panel.getByRole('button', { name: 'Restore Sent to client, v2' }).click();
      const confirm = panel.locator('[data-restore-confirm]');
      await confirm.getByText('Restore this version? The current text is saved as a version first.').waitFor();
      const restore = confirm.getByRole('button', { name: 'Restore', exact: true });
      await restore.waitFor();
      assert.equal(await restore.isDisabled(), false);
      assert.deepEqual(errors, []);
      await tab.close();
    }
    // Blocks without ids: the same content without ids is the same; an extra block without an id is not.
    {
      const { tab, errors } = await open(browser, 1280, { versionContent: { type: 'doc', content: [withoutIds(goals), withoutIds(ship)] } });
      const panel = await openHistory(tab);
      // Polish3 D7: the row itself says so once its check has run.
      await panel.locator('[data-same-as-current="Sent to client, v2"]').waitFor();
      assert.equal(await panel.getByRole('button', { name: 'Restore Sent to client, v2' }).count(), 0);
      assert.deepEqual(errors, []);
      await tab.close();
    }
    {
      const extra = { type: 'paragraph', content: [{ type: 'text', text: 'A paragraph with no id.' }] };
      const { tab, errors } = await open(browser, 1280, { versionContent: { type: 'doc', content: [goals, ship, extra] } });
      const panel = await openHistory(tab);
      await panel.getByRole('button', { name: 'Restore Sent to client, v2' }).click();
      await panel.locator('[data-restore-confirm]').getByRole('button', { name: 'Restore', exact: true }).waitFor();
      assert.deepEqual(errors, []);
      await tab.close();
    }
    // M1 (polish3 D7: the row's own check, run when the list loads): while the version is read, the row's Restore is
    // unavailable ("Checking…"); then the same text says so.
    {
      let release = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const { tab, errors, restores } = await open(browser, 1280, { versionGate: gate });
      const panel = await openHistory(tab);
      const checking = panel.getByRole('button', { name: 'Restore Sent to client, v2' });
      await checking.waitFor();
      assert.equal(await checking.isDisabled(), true, 'unavailable while checking');
      assert.equal((await checking.innerText()).trim(), 'Checking…');
      // Polish3 r2: its text is readable (full opacity, not the disabled fade).
      assert.equal(await checking.evaluate((el: HTMLElement): string => window.getComputedStyle(el).opacity), '1');
      assert.equal(await checking.getAttribute('aria-busy'), 'true');
      await tab.waitForTimeout(300);
      assert.equal(await checking.isDisabled(), true, 'still unavailable');
      await checking.click({ force: true });
      assert.equal(await panel.locator('[data-restore-confirm]').count(), 0, 'nothing to confirm while checking');
      release();
      await panel.locator('[data-same-as-current="Sent to client, v2"]').waitFor();
      assert.deepEqual(restores, [], 'nothing restored');
      assert.deepEqual(errors, []);
      await tab.close();
    }
    // M1, fix round 2 (polish3 D7: in the row): a failed check says so with "Try again", and Restore stays unavailable
    // until a check succeeds; a successful retry then settles it (here the version differs, so Restore asks).
    {
      let failing = true;
      const { tab, errors, restores } = await open(browser, 1280, {
        versionStatus: () => (failing ? 500 : 200),
        versionContent: { type: 'doc', content: [ship, goals] },
      });
      const panel = await openHistory(tab);
      const retry = panel.getByRole('button', { name: 'Try again: Sent to client, v2' });
      await retry.waitFor();
      await panel.getByText('Could not open this version.').first().waitFor();
      const row = panel.getByRole('button', { name: 'Restore Sent to client, v2' });
      assert.equal(await row.isDisabled(), true, 'unavailable after a failed check');
      await row.click({ force: true });
      assert.equal(await panel.locator('[data-restore-confirm]').count(), 0, 'nothing to confirm after a failed check');
      assert.deepEqual(restores, [], 'nothing restored');
      failing = false;
      await retry.click();
      await retry.waitFor({ state: 'detached' });
      await tab.waitForFunction(() => {
        const button = document.querySelector('button[aria-label="Restore Sent to client, v2"]');
        return button instanceof HTMLButtonElement && !button.disabled;
      });
      await row.click();
      const confirm = panel.locator('[data-restore-confirm]');
      await confirm.getByText('Restore this version? The current text is saved as a version first.').waitFor();
      assert.equal(await confirm.getByRole('button', { name: 'Restore', exact: true }).isDisabled(), false);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish3 P18 (visual review 2, ui-P-history-same-390-light.png): the phone History sheet showed "History" twice,
// as its title and as the selected tab right under it. The word shows once (the tab); the sheet keeps its name.
test('polish3 P18: the phone History sheet shows "History" once, and is still named "History"', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, 390, { height: 844, touch: true });
    await tab.getByRole('button', { name: 'History' }).click();
    const sheet = tab.getByRole('dialog', { name: 'History' });
    await sheet.waitFor();
    await sheet.getByRole('tab', { name: 'History' }).waitFor();
    const shown: number = await sheet.evaluate((el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('*'))
      .filter((node) => Array.from(node.childNodes).some((child) => child.nodeType === Node.TEXT_NODE && (child.textContent ?? '').trim() === 'History'))
      .filter((node) => { const r = node.getBoundingClientRect(); return r.width > 1 && r.height > 1; }).length);
    assert.equal(shown, 1, '"History" shows once');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish3 D7 (visual review 2, ui-P-history-different-1280-dark.png, the "Same current B" row): "Same as current"
// holds in the list, not only in the open version. Each row checks its version against the document when the list
// loads (the same ordered full-content equality), and its Restore is unavailable until that check has run.
test('polish3 D7: each History row is checked when the list loads; a version the same as now says so without View', async () => {
  const browser = await launch();
  try {
    {
      // Every version matches the document (the harness's default): no row offers Restore, and none was opened.
      const { tab, errors } = await open(browser, 1280);
      const panel = await openHistory(tab);
      await panel.locator('[data-same-as-current="Sent to client, v2"]').waitFor();
      await tab.waitForFunction(() => document.querySelectorAll('[data-same-as-current]').length === 2);
      // Polish3 r2: each is status text, not a button, and holds no button.
      for (const status of await panel.locator('[data-same-as-current]').all()) {
        assert.equal(await status.evaluate((el: HTMLElement): string => el.tagName), 'SPAN');
        assert.equal(await status.locator('button').count(), 0);
      }
      assert.equal(await panel.getByRole('button', { name: /^Same as current/ }).count(), 0, 'no "Same as current" button');
      assert.equal(await panel.getByRole('button', { name: /^Restore / }).count(), 0, 'no Restore on a version the same as now');
      assert.equal(await panel.getByRole('button', { name: /^Hide / }).count(), 0, 'no version was opened');
      assert.equal(await panel.getByRole('tab', { name: 'Changes' }).count(), 0);
      assert.deepEqual(errors, []);
      await tab.close();
    }
    {
      // A version that differs: Restore is offered once its check has run, still without View.
      const { tab, errors } = await open(browser, 1280, {
        versionContent: { type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'b2' }, content: [{ type: 'text', text: 'Ship the old checkout.' }] }] },
      });
      const panel = await openHistory(tab);
      await tab.waitForFunction(() => {
        const button = document.querySelector('button[aria-label="Restore Sent to client, v2"]');
        return button instanceof HTMLButtonElement && !button.disabled && button.textContent === 'Restore';
      });
      assert.equal(await panel.locator('[data-same-as-current]').count(), 0);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

// Polish3 fix round 1 (review I2): with 100 versions, rows check only in or near view, at most 4 reads at once, and
// computing no display diff (the version-compare source is called for rows only from the open version's view).
test('polish3 r1 (I2): with 100 versions History reads only rows in or near view, at most 4 at once', async () => {
  const browser = await launch();
  try {
    const versions = Array.from({ length: 100 }, (_, i) => ({
      id: `v-${i}`, kind: 'named', name: `Version ${i + 1}`, title: 'Launch spec', created_by: 'u-ana', agent_user_id: null,
      created_at: new Date(Date.now() - (i + 1) * 60 * 60_000).toISOString(), size_bytes: 640,
    }));
    const { tab, errors, versionReads } = await open(browser, 1280, { versions, versionDelay: 150 });
    await tab.addStyleTag({ content: '#root { height: 100vh; }' });
    const panel = await openHistory(tab);
    await panel.locator('[data-same-as-current="Version 1"]').waitFor();
    await tab.waitForTimeout(1500);
    assert.ok(versionReads.max <= 4, `at most 4 reads at once (${JSON.stringify(versionReads)})`);
    assert.ok(versionReads.total >= 4 && versionReads.total < 40, `only rows in or near view are read (${JSON.stringify(versionReads)})`);
    // A row far below is not checked yet: its Restore is unavailable ("Checking…").
    const last = panel.getByRole('button', { name: 'Restore Version 100' });
    assert.equal(await last.isDisabled(), true, 'an unchecked row offers no Restore');
    // Scrolled into view, it is checked.
    await last.scrollIntoViewIfNeeded();
    await panel.locator('[data-same-as-current="Version 100"]').waitFor();
    assert.ok(versionReads.max <= 4, `still at most 4 at once (${JSON.stringify(versionReads)})`);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
  // The display diff is computed only where it is shown: RowRestore asks for no rows.
  const source = readFileSync(path.join(web, 'src/components/documents/document-history-panel.tsx'), 'utf8');
  const row = source.slice(source.indexOf('function RowRestore'), source.indexOf('function VersionChanges'));
  assert.match(row, /withRows: false/, 'a row computes no display diff');
  assert.doesNotMatch(row, /compareVersions/);
});

test('U13 (c): a long agent version name is clamped to two lines with the whole name as its title; an undo reads "Undid an agent edit: …"', async () => {
  const browser = await launch();
  try {
    const long = 'Agent edit: Rewrite the retry section so a failed card payment keeps the sheet open, logs every attempt, stops after three tries and tells the buyer what to do next';
    const at = new Date(Date.now() - 10 * 60_000).toISOString();
    const { tab, errors } = await open(browser, 1280, {
      members: [...MEMBERS, { id: 'u-bot', name: 'Defty', kind: 'agent', avatar_url: null }],
      versions: [
        { id: 'v-undo', kind: 'restore', name: 'Undo of Agent edit: Tighten the retry section', title: 'Launch spec', created_by: 'u-ana', agent_user_id: null, created_at: at, size_bytes: 700 },
        { id: 'v-agent', kind: 'agent', name: long, title: 'Launch spec', created_by: 'u-ana', agent_user_id: 'u-bot', created_at: at, size_bytes: 900 },
      ],
    });
    const panel = await openHistory(tab);
    const label = panel.locator(`[title="${long}"]`);
    await label.waitFor();
    const look = await label.evaluate((el: HTMLElement) => {
      const style = getComputedStyle(el);
      // A line-height of "normal" has no number: bound it at 1.5 × the font size (two such lines are still under three real ones).
      const lineHeight = Number.isFinite(parseFloat(style.lineHeight)) ? parseFloat(style.lineHeight) : parseFloat(style.fontSize) * 1.5;
      return { clamp: style.webkitLineClamp, lineHeight, height: el.clientHeight, full: el.scrollHeight, text: el.textContent };
    });
    assert.equal(look.text, long, 'the whole name is in the row');
    assert.equal(look.clamp, '2', 'a two-line clamp');
    assert.ok(look.height <= look.lineHeight * 2 + 1, `two lines at most (${look.height}px, line ${look.lineHeight}px)`);
    assert.ok(look.full > look.height, 'the rest is clamped');
    await panel.getByText(/· Defty for Ana Rao$/).waitFor();
    await panel.getByText('Undid an agent edit: Tighten the retry section').waitFor();
    assert.equal(await panel.getByText(/Undo of Agent edit/).count(), 0, 'not the stored name');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('U13 (d): no access shows "You don\'t have access to this document" with "Go to Drives", naming no one', async () => {
  const browser = await launch();
  try {
    for (const status of [403, 404]) {
      const { tab, errors } = await open(browser, 1280, {
        documentReply: () => ({ status, body: { error: 'Document not found', code: 'NOT_FOUND' } }),
        ready: 'You don\'t have access to this document',
      });
      await tab.getByText('Ask for access, or go back to your drives.').waitFor();
      assert.equal(await tab.getByRole('button', { name: 'Request access' }).count(), 1, `${status}: Request access (B3)`);
      assert.equal(await tab.getByRole('link', { name: 'Go to Drives' }).getAttribute('href'), '/drive');
      const text = await tab.evaluate(() => document.body.innerText);
      assert.doesNotMatch(text, /Ana Rao|Viewer|Engineering|Launch spec/, `${status}: no person, drive or title is named`);
      assert.equal(await tab.getByRole('button', { name: 'History' }).count(), 0, `${status}: no header`);
      assert.deepEqual(errors, []);
      await tab.close();
    }
    // Another failure: "Couldn't load this document", and "Try again" reads it again.
    let failing = true;
    const { tab, errors } = await open(browser, 1280, {
      documentReply: () => (failing ? { status: 500, body: { error: 'Internal error', code: 'INTERNAL' } } : { status: 200, body: { document: DOCUMENT } }),
      ready: 'Couldn\'t load this document',
    });
    await tab.getByText('Check your connection and try again.').waitFor();
    failing = false;
    await tab.getByRole('button', { name: 'Try again' }).click();
    await tab.getByText('Ship the checkout redesign.').waitFor();
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('U13 (e): the loading skeleton shows before the document answers', async () => {
  const browser = await launch();
  try {
    let answer!: () => void;
    const gate = new Promise<void>((resolve) => { answer = resolve; });
    const { tab, errors } = await open(browser, 1280, { documentGate: gate, ready: null });
    const title = tab.locator('.skeleton.h-8');
    await title.waitFor();
    assert.ok((await title.boundingBox())!.height >= 31, 'the title bar is 32 px');
    assert.ok(await tab.locator('.skeleton').count() >= 4, 'the title and three lines');
    assert.equal(await tab.getByText('Loading…').count(), 0, 'not "Loading…"');
    answer();
    await tab.getByText('Ship the checkout redesign.').waitFor();
    assert.equal(await tab.locator('.skeleton.h-8').count(), 0);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('U13 (f): at 390×844 with touch, presence shows 2 avatars and "+n", and History, Share and ⋯ are each at least 44×44', async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('A spec three people have open');
    const people = ['u-ana', 'u-sam', 'u-mia'].map((id, index) => ({ clientId: 601 + index, clock: 1, state: { user: { id, color: ['#2563eb', '#db2777', '#059669'][index] } } }));
    const { tab, errors } = await open(browser, 390, {
      height: 844, touch: true,
      document: { live: true, content_json: undefined },
      members: [...MEMBERS, { id: 'u-sam', name: 'Sam Lee', kind: 'human' }, { id: 'u-mia', name: 'Mia Moss', kind: 'human' }],
      collab: { mode: 'sync', doc, awareness: () => people },
      ready: 'A spec three people have open',
    });
    const group = tab.locator('[aria-label="People here now"]');
    await group.locator('[aria-label="Mia Moss"]').waitFor({ state: 'attached' });
    const shown: Array<{ name: string | null; size: number; text: string | null }> = await group.locator('[role="img"]').evaluateAll((els: HTMLElement[]) => els
      .filter((el) => el.getBoundingClientRect().width > 0)
      .map((el) => ({ name: el.getAttribute('aria-label'), size: el.getBoundingClientRect().width, text: el.textContent })));
    assert.equal(shown.length, 2, 'two avatars at phone width');
    for (const avatar of shown) assert.equal(Math.round(avatar.size), 28, `${avatar.name}: 28 px`);
    assert.ok(shown.some((avatar) => avatar.text === 'AR'), 'two-letter initials');
    const more = await group.evaluate((el: HTMLElement) => [...el.querySelectorAll('span')]
      .filter((node) => node.getBoundingClientRect().width > 0 && /^\+\d+$/.test(node.textContent ?? '')).map((node) => node.textContent));
    assert.deepEqual(more, ['+1']);
    for (const name of ['History', 'Share', 'More actions']) {
      const box = await tab.getByRole('button', { name, exact: true }).boundingBox();
      assert.ok(box, `${name}: on screen`);
      const size = await tapSize(tab.getByRole('button', { name, exact: true }));
      assert.ok(size.width >= 44 - 0.5 && size.height >= 44 - 0.5, `${name}: ${box.width}×${box.height}`);
      assert.ok(box.x >= 0 && box.x + box.width <= 390.5, `${name}: inside the viewport`);
    }
    const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `nothing past the viewport (overflow ${overflow}px)`);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish3 P13 (visual review 2, ui-P-long-scroll-390-dark.png): on a phone the sticky Format bar left a gap under
// the header, with body text showing above it and cut behind it. It now sits flush under the header, edge to edge across
// the document's scroll area, square at the top, on an opaque background.
type StickyBar = {
  top: number; mainTop: number; left: number; right: number; mainLeft: number; mainRight: number;
  background: string; radius: string; corners: boolean[];
};
test('polish3 P13: on a phone the sticky Format bar sits flush under the header, edge to edge, on an opaque background', async () => {
  const browser = await launch();
  try {
    const texts = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}: useful workspace context that wraps onto more than one line on a phone.`);
    const { doc } = serverDoc(texts);
    const { tab, errors } = await open(browser, 390, {
      height: 844, touch: true,
      document: { live: true, content_json: undefined },
      collab: { mode: 'sync', doc },
      ready: texts[29]!,
    });
    // The layout gives the page a definite height (as in the P6 case); the document scrolls in <main>.
    await tab.addStyleTag({ content: '#root { height: 100vh; }' });
    await tab.waitForFunction(() => { const main = document.querySelector('main')!; return main.scrollHeight > main.clientHeight + 200; });
    await tab.locator('main').evaluate((el: HTMLElement) => { el.scrollTop = el.scrollHeight; });
    await tab.waitForTimeout(150);
    const bar: StickyBar = await tab.evaluate((): StickyBar => {
      const main = document.querySelector('main')!;
      const toolbar = document.querySelector('[data-testid="document-toolbar"]') as HTMLElement;
      const m = main.getBoundingClientRect();
      const b = toolbar.getBoundingClientRect();
      const style = window.getComputedStyle(toolbar);
      const corners = [[b.x + 1, b.y + 1], [b.x + b.width - 1, b.y + 1]]
        .map(([x, y]) => toolbar.contains(document.elementFromPoint(x!, y!)));
      return {
        top: b.y, mainTop: m.y, left: b.x, right: b.x + b.width, mainLeft: m.x, mainRight: m.x + main.clientWidth,
        background: style.backgroundColor, radius: style.borderTopLeftRadius, corners,
      };
    });
    assert.ok(Math.abs(bar.top - bar.mainTop) <= 0.5, `flush under the header (${JSON.stringify(bar)})`);
    assert.ok(bar.left <= bar.mainLeft + 0.5 && bar.right >= bar.mainRight - 0.5, `edge to edge (${JSON.stringify(bar)})`);
    assert.ok(/^rgb\(/.test(bar.background), `an opaque background (${bar.background})`);
    assert.equal(bar.radius, '0px', 'square at the top, so nothing shows in its corners');
    assert.deepEqual(bar.corners, [true, true], 'its top corners are the bar, not text behind it');
    const overflow: number = await tab.evaluate((): number => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `nothing past the viewport (overflow ${overflow}px)`);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('DOCS-UI verify V20: at 390×844 with touch the breadcrumb link, the title field, Format and every formatting button are at least 44 px', async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('A spec to format on a phone');
    const { tab, errors } = await open(browser, 390, {
      height: 844, touch: true,
      document: { live: true, content_json: undefined },
      collab: { mode: 'sync', doc },
      ready: 'A spec to format on a phone',
    });
    const nav = tab.getByRole('navigation', { name: 'Breadcrumb' });
    const crumb = nav.getByRole('link', { name: 'Engineering', exact: true });
    const crumbBox = (await crumb.boundingBox())!;
    assert.ok(crumbBox.width >= 44 - 0.5 && crumbBox.height >= 44 - 0.5, `the breadcrumb link is ${crumbBox.width}×${crumbBox.height}`);
    // The visual line stays: the link's text and the current page's name share one centre line.
    const centres = await nav.evaluate((el: HTMLElement) => {
      const link = el.querySelector('a')!;
      const range = document.createRange();
      range.selectNodeContents(link);
      const text = range.getBoundingClientRect();
      const current = el.querySelector('[aria-current="page"]')!.getBoundingClientRect();
      return { link: text.y + text.height / 2, current: current.y + current.height / 2 };
    });
    assert.ok(Math.abs(centres.link - centres.current) <= 1, `one line (${JSON.stringify(centres)})`);

    const title = (await tab.getByRole('textbox', { name: 'Document title' }).boundingBox())!;
    assert.ok(title.height >= 44 - 0.5, `the title field is ${title.width}×${title.height}`);

    const format = tab.getByRole('button', { name: 'Format', exact: true });
    const formatBox = (await format.boundingBox())!;
    assert.ok(formatBox.width >= 44 - 0.5 && formatBox.height >= 44 - 0.5, `Format is ${formatBox.width}×${formatBox.height}`);
    await format.tap();
    const names = ['Bold', 'Italic', 'Underline', 'Strikethrough', 'Code', 'Highlight', 'Heading', 'Subheading',
      'Bullet list', 'Numbered list', 'Checkbox list', 'Quote', 'Divider', 'Table', 'Image'];
    for (const name of names) {
      const box = (await tab.getByRole('toolbar', { name: 'Formatting' }).getByRole('button', { name, exact: true }).boundingBox())!;
      assert.ok(box.width >= 44 - 0.5 && box.height >= 44 - 0.5, `${name} is ${box.width}×${box.height}`);
      assert.ok(box.x >= 0 && box.x + box.width <= 390.5, `${name}: inside the viewport`);
    }
    const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `nothing past the viewport (overflow ${overflow}px)`);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('170: the title shows once: on the page, and in the bar only after the page has scrolled past it', async () => {
  const browser = await launch();
  try {
    const texts = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: useful workspace context that wraps onto more than one line.`);
    for (const width of [1280, 390]) {
      const { doc } = serverDoc(texts);
      const { tab, errors } = await open(browser, width, {
        height: 844, touch: width === 390,
        document: { live: true, content_json: undefined },
        collab: { mode: 'sync', doc },
        ready: texts[39]!,
      });
      await tab.addStyleTag({ content: '#root { height: 100vh; }' });
      await tab.waitForFunction(() => { const main = document.querySelector('main')!; return main.scrollHeight > main.clientHeight + 200; });
      const inBar = tab.getByRole('navigation', { name: 'Breadcrumb' }).locator('[aria-current="page"]');
      const barWidth = () => inBar.evaluate((el: HTMLElement) => el.getBoundingClientRect().width);
      assert.equal(await inBar.count(), 1, `${width}: the bar always names the document for a screen reader`);
      assert.ok(await barWidth() <= 1.5, `${width}: at the top the bar shows no title`);
      await tab.locator('main').evaluate((el: HTMLElement) => { el.scrollTop = el.scrollHeight; });
      await tab.waitForFunction(() => document.querySelector('nav[aria-label="Breadcrumb"] [aria-current="page"]')!.getBoundingClientRect().width > 20);
      await tab.locator('main').evaluate((el: HTMLElement) => { el.scrollTop = 0; });
      await tab.waitForFunction(() => document.querySelector('nav[aria-label="Breadcrumb"] [aria-current="page"]')!.getBoundingClientRect().width <= 1.5);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('DOCS-UI verify V20: at 1280 px the breadcrumb, the title field and the formatting buttons keep their desktop sizes', async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('A spec on a desktop');
    const { tab, errors } = await open(browser, 1280, {
      document: { live: true, content_json: undefined },
      collab: { mode: 'sync', doc },
      ready: 'A spec on a desktop',
    });
    const crumb = (await tab.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Engineering', exact: true }).boundingBox())!;
    assert.ok(crumb.height < 30, `the breadcrumb link keeps its line height (${crumb.height})`);
    const bold = (await tab.getByRole('toolbar', { name: 'Formatting' }).getByRole('button', { name: 'Bold', exact: true }).boundingBox())!;
    assert.equal(Math.round(bold.height), 32, 'a formatting button stays 32 px');
    assert.equal(Math.round(bold.width), 32);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish2 P2 and P3 (visual review: ui-V12-390-light.png, ui-V12-1280-light.png, ui-V11-390-dark.png). A long
// unbroken title wraps (overflow-wrap: anywhere) instead of being clipped mid-glyph, in the editable field and in the
// read-only heading. On a phone the title is at least the size of an H2 in the document (the iOS no-zoom rule set every
// field to 16 px, the title too).
test('polish2 P2, P3: a long unbroken title wraps at 390 and 1280, and on a phone it is at least an H2', async () => {
  const browser = await launch();
  try {
    const long = `Retry ${'a'.repeat(90)}`;
    const h2Size = (tab: any) => tab.evaluate(() => {
      const probe = document.createElement('div');
      probe.className = 'deft-editor';
      probe.innerHTML = '<h2>Heading</h2>';
      document.body.append(probe);
      const size = parseFloat(getComputedStyle(probe.firstElementChild!).fontSize);
      probe.remove();
      return size;
    });
    const measure = (field: any) => field.evaluate((el: HTMLElement) => {
      const style = getComputedStyle(el);
      return { scroll: el.scrollWidth, client: el.clientWidth, scrollH: el.scrollHeight, clientH: el.clientHeight, size: parseFloat(style.fontSize) };
    });
    for (const width of [390, 1280]) {
      const { doc } = serverDoc('Body text');
      const { tab, errors } = await open(browser, width, {
        height: 844, touch: width === 390,
        document: { live: true, content_json: undefined, title: long },
        collab: { mode: 'sync', doc },
        ready: 'Body text',
      });
      const field = tab.getByRole('textbox', { name: 'Document title' });
      assert.equal(await field.inputValue(), long);
      const box = (await field.boundingBox())!;
      const fits = await measure(field);
      assert.ok(fits.scroll <= fits.client, `${width}: the title doesn't run past its box (${JSON.stringify(fits)})`);
      assert.ok(fits.scrollH <= fits.clientH + 1, `${width}: every line shows (${JSON.stringify(fits)})`);
      assert.ok(box.height >= fits.size * 2, `${width}: it wraps onto more lines (${box.height} px at ${fits.size} px)`);
      assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5, `${width}: inside the viewport`);
      const h2 = await h2Size(tab);
      if (width === 390) assert.ok(fits.size >= h2, `390: the title (${fits.size} px) is at least an H2 (${h2} px)`);
      // Enter still saves rather than adding a line.
      await field.click();
      await tab.keyboard.press('End');
      await tab.keyboard.press('Enter');
      assert.equal(await field.inputValue(), long, `${width}: Enter adds no line`);
      const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `${width}: nothing past the viewport (${overflow}px)`);
      assert.deepEqual(errors, []);
      await tab.close();

      // The read-only heading (live editing off) wraps too.
      const readOnly = await open(browser, width, { height: 844, touch: width === 390, document: { live: false, title: long }, ready: null });
      const heading = readOnly.tab.getByRole('heading', { level: 1, name: long });
      await heading.waitFor();
      const shown = await measure(heading);
      assert.ok(shown.scroll <= shown.client, `${width}: the read-only heading wraps (${JSON.stringify(shown)})`);
      if (width === 390) assert.ok(shown.size >= h2, `390: the read-only heading is at least an H2 (${shown.size} px)`);
      await readOnly.tab.close();
    }
  } finally {
    await browser.close();
  }
});

// --- DOCS-UI U13 fix round 1: the comparison follows the document while it is open; its tabs work by keyboard ---

/** The server's copy with block ids (paragraphs), as the live editor and the stored versions carry them. */
function idDoc(blocks: Array<[string, string]>) {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  const texts = new Map<string, Y.XmlText>();
  for (const [id, text] of blocks) {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.setAttribute('id', id);
    const yText = new Y.XmlText();
    yText.insert(0, text);
    paragraph.insert(0, [yText]);
    fragment.insert(fragment.length, [paragraph]);
    texts.set(id, yText);
  }
  return { doc, texts };
}

test('U13 fix 1 (live): an open comparison follows an agent\'s edit, then a Restore, without being reopened', async () => {
  const browser = await launch();
  try {
    const { doc, texts } = idDoc([['b1', 'Goals for the launch'], ['b2', 'Ship the checkout redesign.']]);
    // The version is the document as it is now, in the stored (canonical) form.
    const versionContent = yDocToJson(doc);
    const original = 'Ship the checkout redesign.';
    const { tab, errors, restores } = await open(browser, 1280, {
      document: { live: true, content_json: undefined },
      // DOCS-UI polish (U13 review): ?content=1 answers the stored JSON as it is before the edit, the same as the
      // version, so a comparison read from the stored copy starts at "No changes" too and can only fail on going stale.
      content: () => ({ status: 200, body: { document: { ...DOCUMENT, live: true, content_json: versionContent } } }),
      collab: { mode: 'sync', doc },
      versionContent,
      ready: 'Goals for the launch',
      // The restore, as the writer does it: the document goes back to the version, and live clients get the update.
      restore: () => {
        const b2 = texts.get('b2')!;
        b2.delete(original.length, b2.length - original.length);
        return { status: 200, body: { success: true } };
      },
    });
    const panel = await openHistory(tab);
    await panel.getByRole('button', { name: 'View Sent to client, v2' }).click();
    await panel.getByText('No changes since this version.').waitFor();

    // An agent's edit lands while the comparison stays open (a Yjs update from the server).
    texts.get('b2')!.insert(original.length, ' Then measure the drop-off.');
    await tab.locator('.ProseMirror').getByText('Ship the checkout redesign. Then measure the drop-off.').waitFor();
    await panel.getByText('Ship the checkout redesign. Then measure the drop-off.').waitFor();
    assert.equal(await panel.getByText('No changes since this version.').count(), 0, 'the comparison shows the edit');

    // Restore: the comparison is back to no changes, still open.
    await panel.getByRole('button', { name: 'Restore Sent to client, v2' }).click();
    await panel.getByRole('button', { name: 'Restore', exact: true }).click();
    await panel.getByText('Restored “Sent to client, v2”. Everyone with the document open sees it now.').waitFor();
    await panel.getByText('No changes since this version.').waitFor();
    assert.equal(await panel.getByText('Ship the checkout redesign. Then measure the drop-off.').count(), 0);
    assert.deepEqual(restores, ['v-named']);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('a document asks before it closes while the server has not confirmed a change, and says so when offline', async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('Ship the checkout redesign.');
    let down = false;
    const { tab, errors, sockets } = await open(browser, 1280, {
      document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc, down: () => down },
    });
    const asks = () => tab.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    const settles = async (expected: boolean, what: string) => {
      const until = Date.now() + 8_000;
      while (await asks() !== expected) {
        assert.ok(Date.now() < until, what);
        await tab.waitForTimeout(50);
      }
    };
    await settles(false, 'nothing typed: it does not ask');

    const notice = tab.getByText('You’re offline. Keep this tab open until you reconnect, or your latest changes will be lost.');
    const drop = async () => {
      down = true;
      await sockets.at(-1).close({ code: 1011 });
      await notice.waitFor();
    };
    await drop();
    // Connections that open and are refused again: nothing of this page is at stake.
    const before = sockets.length;
    const until = Date.now() + 15_000;
    while (sockets.length < before + 2) {
      assert.ok(Date.now() < until, 'it tries to reconnect');
      await tab.waitForTimeout(50);
    }
    assert.equal(await asks(), false, 'offline with nothing typed: it does not ask');
    await tab.locator('.ProseMirror').getByText('Ship the checkout redesign.').click();
    await tab.keyboard.press('End');
    await tab.keyboard.type(' Typed offline.');
    assert.equal(await asks(), true, 'offline with a change: it asks');

    down = false;
    // The pause between two tries doubles, up to 30 seconds.
    await notice.waitFor({ state: 'detached', timeout: 40_000 });
    await settles(false, 'confirmed after the reconnect: it does not ask');
    assert.ok(JSON.stringify(yDocToJson(doc)).includes('Typed offline.'), 'the server has the change');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

for (const [what, kind, keys, code = 4429] of [
  ['a document', 'document', ['Typed offline']],
  ['a document that too many people have open', 'document', ['Typed offline'], 4430],
  // A cell still open for typing counts too, beside a finished one and on its own.
  ['two cells of a spreadsheet', 'spreadsheet', ['Typed offline', 'Enter', 'And more']],
  ['one open cell of a spreadsheet', 'spreadsheet', ['Typed offline']],
] as const) {
  test(`what was typed offline in ${what} stays on the screen while live editing is full, and is saved once there is room`, async () => {
    const browser = await launch();
    try {
      const doc = kind === 'document' ? serverDoc('Ship the checkout redesign.').doc : sheetToYDoc(createEmptySnapshot());
      const words = keys.filter((key) => key !== 'Enter');
      const saved = () => words.filter((word) => JSON.stringify(kind === 'document' ? yDocToJson(doc) : yDocToSnapshot(doc)).includes(word));
      let down: boolean | { code: number; reason: string } = false;
      const { tab, errors, sockets } = await open(browser, 1280, {
        document: { live: true, content_json: undefined, kind }, collab: { mode: 'sync', doc, down: () => down }, ready: null,
      });
      const text = tab.locator(kind === 'document' ? '.ProseMirror' : '[role="grid"]');
      await text.waitFor();
      down = true;
      await sockets.at(-1).close({ code: 1011 });
      await tab.getByText(/You’re offline\./).waitFor();
      if (kind === 'document') await text.getByText('Ship the checkout redesign.').click();
      else await text.getByRole('gridcell').first().click();
      for (const key of keys) await (key === 'Enter' ? tab.keyboard.press(key) : tab.keyboard.type(key));
      down = { code, reason: code === 4430 ? 'crowded' : 'busy' };
      const notice = tab.getByText(`${code === 4430 ? 'Too many people have this document open' : 'Live editing is full'} right now: keep this tab open until your latest changes are saved.`, { exact: true });
      const refused = sockets.length;
      await notice.waitFor({ timeout: 40_000 });
      assert.ok(sockets.length <= refused + 1, 'said at the first refusal');
      for (const word of words) await text.getByText(word).first().waitFor({ timeout: 3_000 });
      assert.deepEqual(saved(), []);
      assert.equal(await asksBeforeClosing(tab), true, 'closing the tab asks');
      // Nothing more goes in until there is room: neither text nor a title.
      if (kind === 'document') assert.equal(await text.getAttribute('contenteditable'), 'false');
      assert.equal(await tab.getByRole('textbox', { name: /title/i }).count(), 0);
      down = false;
      await notice.waitFor({ state: 'detached', timeout: 40_000 });
      await eventually(() => saved().length === words.length, 'all of it is saved');
      for (const word of words) await text.getByText(word).first().waitFor();
      assert.equal(await asksBeforeClosing(tab), false, 'nothing waits any more');
      assert.deepEqual(errors, []);
      await tab.close();
    } finally {
      await browser.close();
    }
  });
}

test('access that ends while live editing is full ends the page, also with words on it that wait', async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('Ship the checkout redesign.');
    let down: boolean | { code: number; reason: string } = false;
    let lost = false;
    const { tab, sockets } = await open(browser, 1280, {
      document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc, down: () => down }, ready: 'Ship the checkout redesign.',
      content: () => (lost ? { status: 403, body: { error: 'Document not found', code: 'NOT_FOUND' } } : { status: 200, body: { document: { ...DOCUMENT, live: true } } }),
    });
    down = true;
    await sockets.at(-1).close({ code: 1011 });
    await tab.getByText(/You’re offline\./).waitFor();
    await tab.locator('.ProseMirror').getByText('Ship the checkout redesign.').click();
    await tab.keyboard.type('Typed offline');
    down = { code: 4429, reason: 'busy' };
    await tab.getByText(/keep this tab open until your latest changes are saved/).waitFor({ timeout: 40_000 });
    lost = true;
    await tab.getByText('You don\'t have access to this document').waitFor({ timeout: 20_000 });
    assert.equal(await tab.locator('.ProseMirror').count(), 0, 'no document body');
    assert.equal(await tab.getByText('Typed offline').count(), 0, 'nothing of the text');
  } finally {
    await browser.close();
  }
});

test('a document somebody can only read never asks before it closes, and says nothing of changes', async () => {
  const browser = await launch();
  try {
    for (const role of ['view', 'comment'] as const) {
      const { doc } = serverDoc('Ship the checkout redesign.');
      let down = false;
      const { tab, sockets } = await open(browser, 1280, {
        document: { live: true, content_json: undefined, role }, collab: { mode: 'sync', doc, scope: 'readonly', down: () => down },
      });
      down = true;
      await sockets.at(-1).close({ code: 1011 });
      await tab.getByText('You’re offline.', { exact: true }).waitFor();
      assert.equal(await tab.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), false, role);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('U13 fix 1 (read-only): after a Restore the comparison reads the stored content again', async () => {
  const browser = await launch();
  try {
    const older = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { id: 'b1', level: 2 }, content: [{ type: 'text', text: 'Goals' }] },
        { type: 'paragraph', attrs: { id: 'b2' }, content: [{ type: 'text', text: 'Ship the old checkout.' }] },
      ],
    };
    let restored = false;
    let contentReads = 0;
    const { tab, errors } = await open(browser, 1280, {
      versionContent: older,
      content: () => {
        contentReads += 1;
        return { status: 200, body: { document: { ...DOCUMENT, content_json: restored ? older : CONTENT } } };
      },
      restore: () => { restored = true; return { status: 200, body: { success: true } }; },
    });
    const panel = await openHistory(tab);
    await panel.getByRole('button', { name: 'View Sent to client, v2' }).click();
    await panel.getByText('Ship the old checkout.').waitFor();
    const readsBefore = contentReads;
    await panel.getByRole('button', { name: 'Restore Sent to client, v2' }).click();
    await panel.getByRole('button', { name: 'Restore', exact: true }).click();
    await panel.getByText('No changes since this version.').waitFor();
    assert.ok(contentReads > readsBefore, 'the stored content was read again');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('U13 fix 1: the comparison tabs work by keyboard: one tab stop, Left/Right and Home/End select and focus', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, 1280);
    const panel = await openHistory(tab);
    await panel.getByRole('button', { name: 'View Sent to client, v2' }).click();
    const changes = panel.getByRole('tab', { name: 'Changes' });
    const full = panel.getByRole('tab', { name: 'Full text' });
    await changes.waitFor();
    const state = async () => ({
      changes: [await changes.getAttribute('aria-selected'), await changes.getAttribute('tabindex')],
      full: [await full.getAttribute('aria-selected'), await full.getAttribute('tabindex')],
      focused: await tab.evaluate(() => document.activeElement?.textContent ?? null),
    });
    await changes.focus();
    assert.deepEqual(await state(), { changes: ['true', '0'], full: ['false', '-1'], focused: 'Changes' }, 'roving tabIndex');
    await tab.keyboard.press('ArrowRight');
    assert.deepEqual(await state(), { changes: ['false', '-1'], full: ['true', '0'], focused: 'Full text' }, 'ArrowRight');
    await panel.getByText('Ship the checkout redesign.').waitFor();
    await tab.keyboard.press('ArrowRight');
    assert.deepEqual(await state(), { changes: ['true', '0'], full: ['false', '-1'], focused: 'Changes' }, 'ArrowRight wraps');
    await tab.keyboard.press('ArrowLeft');
    assert.equal((await state()).focused, 'Full text', 'ArrowLeft wraps');
    await tab.keyboard.press('Home');
    assert.deepEqual(await state(), { changes: ['true', '0'], full: ['false', '-1'], focused: 'Changes' }, 'Home');
    await tab.keyboard.press('End');
    assert.deepEqual(await state(), { changes: ['false', '-1'], full: ['true', '0'], focused: 'Full text' }, 'End');
    // The tab panel is labelled by the selected tab.
    assert.equal(await panel.getByRole('tabpanel', { name: 'Full text' }).count(), 1);
    // Tab leaves the tab list (one tab stop): it never lands on the other tab.
    await tab.keyboard.press('Tab');
    assert.notEqual((await state()).focused, 'Changes');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

// ---------------------------------------------------------------------------
// 6b final review I4: S1's comment notices and MCP results link to /d/<id>?comment=<thread id>. The page opens
// Comments with that thread selected and scrolled into view, under the Resolved filter when it is resolved; a second
// link while the document is open moves there. A thread that isn't there, or that the reader can't see (the list
// never holds it), opens the panel with nothing revealed and no error.

const commentAt = new Date(Date.now() - 30 * 60_000).toISOString();
const commentThread = (id: string, text: string, resolved = false) => ({
  id, block_id: 'b2', anchor: { quote: 'Ship the checkout' }, body_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
  author: { id: 'u-ana', name: 'Ana Rao' }, agent: null, replies: [], resolved_at: resolved ? commentAt : null, resolved_by: null,
  orphaned: false, created_at: commentAt, updated_at: commentAt,
});
/** Twelve open threads (more than the panel shows at once) and one resolved. */
const COMMENT_THREADS = [
  ...Array.from({ length: 12 }, (_, index) => commentThread(`t-open-${index}`, `Open remark number ${index}`)),
  commentThread('t-resolved', 'Settled remark', true),
];

/** Waits until thread `id` is selected and wholly inside the panel's visible area. */
async function threadShown(tab: any, id: string): Promise<void> {
  await tab.waitForFunction((threadId: string) => {
    const item = document.querySelector(`[data-comment-thread="${threadId}"]`);
    const panel = document.querySelector('[role="tabpanel"][aria-label="Comments"]');
    if (!item || !panel || item.getAttribute('aria-current') !== 'true') return false;
    const a = item.getBoundingClientRect();
    const b = panel.getBoundingClientRect();
    return a.top >= b.top - 1 && a.bottom <= b.bottom + 1 && a.bottom <= window.innerHeight + 1;
  }, id);
}

const filterButton = (tab: any, name: RegExp) => tab.getByRole('group', { name: 'Show comments' }).getByRole('button', { name });

test('6b final review I4: a comment link opens Comments on its open thread, in view; a second link while open moves to it', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, 1280, { comments: COMMENT_THREADS, path: '/d/doc1?comment=t-open-11' });
    const panel = tab.getByRole('tabpanel', { name: 'Comments' });
    await panel.waitFor();
    await threadShown(tab, 't-open-11');
    assert.equal(await filterButton(tab, /^Open \(12\)$/).getAttribute('aria-pressed'), 'true', 'under Open');
    assert.equal(await panel.locator('[aria-current="true"]').count(), 1, 'one thread selected');

    // Another notice followed while the document is open.
    await tab.evaluate(() => (window as any).__deftRouter.push('/d/doc1?comment=t-open-0'));
    await threadShown(tab, 't-open-0');
    assert.equal(await panel.locator('[data-comment-thread="t-open-11"]').getAttribute('aria-current'), null, 'the first is no longer selected');
    await tab.evaluate(() => (window as any).__deftRouter.push('/d/doc1?comment=t-resolved'));
    await threadShown(tab, 't-resolved');
    assert.equal(await filterButton(tab, /^Resolved \(1\)$/).getAttribute('aria-pressed'), 'true', 'the filter moved to Resolved');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('6b final review I4: a link to a resolved thread switches the panel to Resolved and selects it', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, 1280, { comments: COMMENT_THREADS, path: '/d/doc1?comment=t-resolved' });
    await tab.getByRole('tabpanel', { name: 'Comments' }).waitFor();
    await threadShown(tab, 't-resolved');
    assert.equal(await filterButton(tab, /^Resolved \(1\)$/).getAttribute('aria-pressed'), 'true');
    await tab.getByText('Settled remark').waitFor();
    // The reader can still go back to the open threads: the link doesn't pin the filter.
    await filterButton(tab, /^Open \(12\)$/).click();
    await tab.getByText('Open remark number 0').waitFor();
    assert.equal(await filterButton(tab, /^Open \(12\)$/).getAttribute('aria-pressed'), 'true');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('6b final review I4: a link to an unavailable thread opens Comments with nothing revealed and no error', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, 1280, { comments: COMMENT_THREADS, path: '/d/doc1?comment=t-gone' });
    const panel = tab.getByRole('tabpanel', { name: 'Comments' });
    await panel.waitFor();
    await panel.getByText('Open remark number 0').waitFor();
    // Give a late reveal its chance before checking that none happened.
    await tab.waitForTimeout(500);
    assert.equal(await panel.locator('[aria-current="true"]').count(), 0, 'no thread selected');
    assert.equal(await filterButton(tab, /^Open \(12\)$/).getAttribute('aria-pressed'), 'true', 'the filter is left alone');
    assert.equal(await panel.getByRole('alert').count(), 0, 'no error that would confirm it exists');
    assert.equal(await tab.getByText(/no longer available|not found/i).count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

// --- 168 M4: a document mention's link (`?block=<id>`) opens at the block that holds the tag ---

const LINES = Array.from({ length: 60 }, (_, i): [string, string] => [`b${i}`, `Line ${i} of the plan`]);
/** The same lines as stored JSON, for the read-only copy. */
const LINES_JSON = { type: 'doc', content: LINES.map(([id, text]) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] })) };

/** Whether the block `id` is on screen (its whole box inside the viewport). */
async function blockInView(tab: any, id: string): Promise<boolean> {
  return tab.evaluate((blockId: string) => {
    const el = document.querySelector(`.deft-document-editor [data-id="${CSS.escape(blockId)}"]`);
    if (!el) return false;
    const box = el.getBoundingClientRect();
    return box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight;
  }, id);
}

async function waitInView(tab: any, id: string): Promise<void> {
  await tab.waitForFunction((blockId: string) => {
    const el = document.querySelector(`.deft-document-editor [data-id="${CSS.escape(blockId)}"]`);
    if (!el) return false;
    const box = el.getBoundingClientRect();
    return box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight;
  }, id);
}

test('168 M4 (live): ?block= scrolls the live editor to that block once it has synced; without it the page stays at the top', async () => {
  const browser = await launch();
  try {
    for (const width of [390, 1280]) {
      // Control: the block is below the fold when the link names no block.
      const plain = await open(browser, width, { document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc: idDoc(LINES).doc }, ready: 'Line 0 of the plan' });
      await plain.tab.waitForTimeout(500);
      assert.equal(await blockInView(plain.tab, 'b45'), false, `${width}: b45 starts below the fold`);
      assert.equal(await blockInView(plain.tab, 'b0'), true, `${width}: the top is shown`);
      await plain.tab.close();

      const { tab, errors } = await open(browser, width, {
        document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc: idDoc(LINES).doc },
        path: '/d/doc1?block=b45', ready: 'Line 0 of the plan',
      });
      await waitInView(tab, 'b45');
      assert.equal(await blockInView(tab, 'b0'), false, `${width}: the page moved away from the top`);
      assert.deepEqual(errors, [], `${width}: no page errors`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('168 M4 (read-only): ?block= scrolls the stored copy to that block when live editing is off', async () => {
  const browser = await launch();
  try {
    // Full motion here: the reveal is a smooth scroll, and the page must still get there (the rest of the file measures at rest).
    const { tab, errors } = await open(browser, 1280, { document: { live: false, content_json: LINES_JSON }, path: '/d/doc1?block=b50', ready: 'Line 0 of the plan', motion: 'no-preference' });
    await waitInView(tab, 'b50');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('168 M4: a block the document no longer has, or an id that is not a block id, leaves the page at the top with no error', async () => {
  const browser = await launch();
  try {
    // The crafted id would select b45 if it reached the selector unescaped: the page must stay at the top.
    for (const path of ['/d/doc1?block=gone', `/d/doc1?block=${encodeURIComponent('x"], [data-id="b45')}`]) {
      const { tab, errors } = await open(browser, 1280, { document: { live: false, content_json: LINES_JSON }, path, ready: 'Line 0 of the plan' });
      await tab.waitForTimeout(800);
      assert.equal(await blockInView(tab, 'b0'), true, `${path}: still at the top`);
      assert.equal(await blockInView(tab, 'b45'), false, `${path}: b45 not brought into view`);
      assert.deepEqual(errors, [], `${path}: no page errors`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

// 169 L-115: "Print / Save as PDF". The page runs inside the app layout's boxes (src/app/(app)/layout.tsx: a shell one
// screen high that hides what overflows, and the sidebar), in the dark theme, with the History panel open. On paper: the
// whole document over as many pages as it needs, black on white, and none of the app around it.
const PRINT_LINES = 160;
const PRINT_JSON = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { id: 'p0', level: 2 }, content: [{ type: 'text', text: 'Run of show' }] },
    ...Array.from({ length: PRINT_LINES }, (_, i) => ({ type: 'paragraph', attrs: { id: `p${i + 1}` }, content: [{ type: 'text', text: `Step ${i + 1} of the run of show` }] })),
  ],
};

test('169 L-115: Print / Save as PDF prints the whole document in black on white, without the app around it', async () => {
  // The boxes below stand in for the app layout; these are the marks the print styles know them by.
  const layout = readFileSync(path.join(web, 'src/app/(app)/layout.tsx'), 'utf8');
  for (const mark of ['<div data-print-shell=""', '<main data-print-shell-main=""', '<div data-print-shell-content=""']) {
    assert.equal(layout.split(mark).length, 2, `the app layout has ${mark}`);
  }
  assert.equal(layout.split('<div data-print-hide="" className=').length, 3, 'the app layout keeps its sidebar and its header off paper');

  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, 1280, {
      document: { live: false, content_json: PRINT_JSON }, capabilities: { import_export_enabled: true }, ready: 'Step 1 of the run of show',
    });
    // The test runner names the functions below with a helper the page does not have. Colours change at once, not over 150 ms.
    await tab.addScriptTag({ content: 'window.__name = (value) => value;' });
    await tab.addStyleTag({ content: '* { transition: none !important; }' });
    await tab.evaluate(() => {
      const root = document.getElementById('root')!;
      const box = (attribute: string, style: string): HTMLElement => {
        const el = document.createElement('div');
        el.setAttribute(attribute, '');
        el.setAttribute('style', style);
        return el;
      };
      const shell = box('data-print-shell', 'display:flex;height:100dvh;overflow:hidden;background:var(--background)');
      const sidebar = box('data-print-hide', 'display:flex;width:240px;flex-shrink:0');
      sidebar.textContent = 'Sidebar stand-in';
      const main = box('data-print-shell-main', 'display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;overflow:hidden');
      const content = box('data-print-shell-content', 'flex:1;min-width:0;min-height:0;overflow:hidden');
      document.body.append(shell);
      shell.append(sidebar, main);
      main.append(content);
      content.append(root);
      root.style.height = '100%';
      (window as any).__prints = 0;
      window.print = () => { (window as any).__prints += 1; };
    });
    await tab.getByRole('button', { name: 'History' }).click();
    const panel = tab.getByRole('complementary', { name: 'Document panel' });
    await panel.getByText('Sent to client, v2').waitFor();
    await tab.getByRole('button', { name: 'More actions' }).click();
    await tab.getByRole('menuitem', { name: 'Print / Save as PDF' }).click();
    await tab.waitForFunction(() => (window as any).__prints === 1);

    // On screen the page is one screen high, and the app is around the document.
    const aroundIt = [
      tab.getByText('Sidebar stand-in'), panel, tab.getByRole('button', { name: 'Share' }),
      tab.getByText('Live editing is off. This is a read-only copy.'),
    ];
    for (const part of aroundIt) assert.equal(await part.isVisible(), true, 'on screen, the app is shown');

    await tab.emulateMedia({ media: 'print' });
    for (const part of aroundIt) assert.equal(await part.isVisible(), false, 'on paper, the app is left out');
    assert.equal(await tab.getByRole('heading', { name: 'Launch spec', exact: true }).isVisible(), true, 'the title is printed');
    const paper = await tab.evaluate((last: string) => {
      const line = [...document.querySelectorAll('.ProseMirror p')].find((el) => el.textContent === last)!;
      const clipping: string[] = [];
      for (let el = line.parentElement; el && el !== document.documentElement; el = el.parentElement) {
        if (getComputedStyle(el).overflowY !== 'visible') clipping.push(el.tagName + (el.getAttributeNames().find((name) => name.startsWith('data-print')) ?? ''));
      }
      const tone = (css: string) => (css.match(/[0-9.]+/g) ?? []).slice(0, 3).map(Number);
      return { clipping, text: tone(getComputedStyle(line).color), page: tone(getComputedStyle(document.body).backgroundColor) };
    }, `Step ${PRINT_LINES} of the run of show`);
    assert.deepEqual(paper.clipping, [], 'nothing around the last line cuts it off');
    assert.deepEqual(paper.page, [255, 255, 255], 'the page is white in the dark theme');
    assert.ok(paper.text.length === 3 && paper.text.every((channel: number) => channel < 80), `the text is dark (${paper.text.join(', ')})`);

    // The PDF itself: a document this long needs several pages; a page cut at one screen would be a single one.
    const pdf: Buffer = await tab.pdf({ format: 'A4', printBackground: true });
    const pages = (pdf.toString('latin1').match(/[/]Type ?[/]Page(?![a-zA-Z])/g) ?? []).length;
    assert.ok(pages >= 3, `the whole document is in the PDF (${pages} pages)`);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

// ── 170, fix round 1 ───────────────────────────────────────────────────────────────────────────────────────────────

const LONG_PAGE = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: useful workspace context that wraps onto more than one line.`);

test('170: on a phone with three people here the title can be read in the bar: the place is an arrow of 44 px, the title has 120 px or more', async () => {
  const browser = await launch();
  try {
    for (const width of [390, 360]) {
      const { doc } = serverDoc(LONG_PAGE);
      const people = ['u-ana', 'u-sam', 'u-mia'].map((id, index) => ({ clientId: 701 + index, clock: 1, state: { user: { id, color: ['#2563eb', '#db2777', '#059669'][index] } } }));
      const title = 'Checkout redesign: the plan for the spring launch';
      const { tab, errors } = await open(browser, width, {
        height: 780, touch: true,
        document: { live: true, content_json: undefined, title },
        members: [...MEMBERS, { id: 'u-sam', name: 'Sam Lee', kind: 'human' }, { id: 'u-mia', name: 'Mia Moss', kind: 'human' }],
        collab: { mode: 'sync', doc, awareness: () => people },
        ready: LONG_PAGE[39]!,
      });
      await tab.addStyleTag({ content: '#root { height: 100vh; }' });
      const nav = tab.getByRole('navigation', { name: 'Breadcrumb' });
      const place = nav.getByRole('link', { name: 'Engineering', exact: true });
      const faces = tab.getByRole('group', { name: 'People here now' });
      await faces.locator('[aria-label="Mia Moss"]').waitFor({ state: 'attached' });

      // Before scrolling: the place by name, and the people in the line under the title.
      assert.equal(await faces.count(), 1, `${width}: the people show once`);
      assert.equal(await tab.locator('main').getByRole('group', { name: 'People here now' }).count(), 1, `${width}: on the page, not in the bar`);
      const resting = (await place.boundingBox())!;
      assert.ok(resting.width >= 44 - 0.5 && resting.height >= 44 - 0.5, `${width}: the place is ${resting.width}×${resting.height}`);
      const cut: boolean = await place.evaluate((el: HTMLElement) => { const name = el.querySelector('span')!; return name.scrollWidth > name.clientWidth; });
      if (width === 390) assert.equal(cut, false, 'the place is shown whole');

      // After: an arrow that keeps its name, then the title.
      await tab.locator('main').evaluate((el: HTMLElement) => { el.scrollTop = 600; });
      await tab.waitForFunction(() => document.querySelector('nav[aria-label="Breadcrumb"] [aria-current="page"]')!.getBoundingClientRect().width > 20);
      const arrow = (await place.boundingBox())!;
      assert.ok(Math.abs(arrow.width - 44) <= 0.5 && Math.abs(arrow.height - 44) <= 0.5, `${width}: the arrow is ${arrow.width}×${arrow.height}`);
      const name = nav.locator('[aria-current="page"]');
      const shown = (await name.boundingBox())!;
      assert.equal(await name.innerText(), title);
      assert.ok(shown.width >= 120, `${width}: the title has ${shown.width} px`);
      assert.ok(shown.x >= arrow.x + arrow.width - 0.5, `${width}: the title comes after the arrow`);
      let edge = shown.x + shown.width;
      for (const button of ['Comments', 'Share', 'More actions']) {
        const box = (await tab.getByRole('button', { name: button, exact: true }).boundingBox())!;
        const size = await tapSize(tab.getByRole('button', { name: button, exact: true }));
        assert.ok(size.width >= 44 - 0.5 && size.height >= 44 - 0.5, `${width}: ${button} is ${box.width}×${box.height}`);
        assert.ok(box.x >= edge - 0.5 && box.x + box.width <= width + 0.5, `${width}: ${button} has its own place`);
        edge = box.x + box.width;
      }
      assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${width}: nothing past the window`);

      // History has gone into the menu, not away.
      assert.equal(await tab.getByRole('button', { name: 'History', exact: true }).count(), 0);
      await tab.getByRole('button', { name: 'More actions' }).click();
      await tab.getByRole('menuitem', { name: 'History' }).click();
      await tab.getByRole('dialog', { name: 'History' }).getByText('Sent to client, v2').waitFor();
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

// At 1024 px: the narrowest width where the side panel sits beside the document (below it, the panel is a sheet);
// the page is not squeezed there, so what is checked is that the title stays whole and goes back as it was.
test('170: at 1024 px a long title stays whole beside the side panel, and is as it was once the panel closes', async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('A spec with a long name');
    const { tab, errors } = await open(browser, 1024, {
      document: { live: true, content_json: undefined, title: 'Checkout redesign: the plan for the spring launch and everything that follows it in the summer' },
      collab: { mode: 'sync', doc }, comments: [], ready: 'A spec with a long name',
    });
    const field = tab.getByRole('textbox', { name: 'Document title' });
    const size = (): Promise<{ height: number; needed: number; width: number }> => field.evaluate((el: HTMLElement) => ({ height: el.clientHeight, needed: el.scrollHeight, width: el.clientWidth }));
    const before = await size();
    assert.ok(before.needed <= before.height + 1, `whole at first (${JSON.stringify(before)})`);
    await tab.getByRole('button', { name: 'Comments', exact: true }).click();
    await tab.getByRole('complementary', { name: 'Document panel' }).waitFor();
    await tab.waitForTimeout(200);
    const beside = await size();
    // At 1024 px the column is already at its widest, so the panel need not narrow the title; if it ever does, it grows to fit.
    assert.ok(beside.width <= before.width, `the panel never widens the title (${JSON.stringify({ before, beside })})`);
    assert.ok(beside.needed <= beside.height + 1, `whole beside the panel (${JSON.stringify({ before, beside })})`);
    await tab.getByRole('button', { name: 'Close panel' }).click();
    await tab.waitForTimeout(200);
    assert.deepEqual(await size(), before, 'as it was once the panel closes');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

const PAPER_ROWS: Array<PaperRow & { due_date: string | null; id: string; code: 'in_progress' | 'todo'; level: 'p0' | 'p2' }> = [
  { id: 't1', key: 'BCN-17', title: 'Move the basket to the new checkout', code: 'in_progress', status: 'In Progress', assignee: 'Ana Rao', level: 'p0', priority: 'Urgent', due_date: '2026-12-20T12:00:00.000Z', due: '', project: 'Beacon', menu: true },
  { id: 't2', key: 'BCN-18', title: 'Write the release notes', code: 'todo', status: 'To Do', assignee: 'Unassigned', level: 'p2', priority: 'Medium', due_date: null, due: '', project: 'Beacon', menu: false },
];
const PAPER_JSON = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { id: 'h1', level: 2 }, content: [{ type: 'text', text: 'Goals' }] },
    { type: 'paragraph', attrs: { id: 'p1' }, content: [{ type: 'text', text: 'The team ships the redesign in three steps, and each step has one owner who says when it is ready for everyone else to use.' }] },
    { type: 'table', content: [['Plan', 'Owner'], ['Launch 2026', 'Ana']].map((cells, at) => ({
      type: 'tableRow', content: cells.map((cell) => ({ type: at === 0 ? 'tableHeader' : 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: cell }] }] })),
    })) },
    { type: 'taskView', attrs: { config: { v: 1, project_id: null, filters: {}, sort: { by: 'priority', dir: 'asc' }, columns: ['status', 'assignee', 'priority', 'due_date', 'project'], limit: 20 } } },
    { type: 'paragraph', attrs: { id: 'p2' }, content: [{ type: 'text', text: 'After the tasks.' }] },
  ],
};

type Word = { text: string; x: number; y: number; width: number; height: number; look: string };
type Paper = { words: Word[]; card: { x: number; y: number; width: number; height: number; look: string }; lines: string[] };

test('170: on paper a document with a title and a task view is what 169 printed: every word, its place, size, weight, face and colour', async () => {
  const browser = await launch();
  try {
    for (const width of [718, 960]) {
      const { tab, errors } = await open(browser, width, {
        document: { live: false, content_json: PAPER_JSON, title: 'Checkout redesign for the spring launch' },
        taskRows: PAPER_ROWS.map((row) => ({
          id: row.id, key: row.key, title: row.title, status: row.code, assignee: row.assignee === 'Ana Rao' ? { id: 'u-ana', name: 'Ana Rao' } : null, assignee_hidden: false,
          priority: row.level, due_date: row.due_date, project: { id: 'pr1', name: row.project }, allowed_next_statuses: row.menu ? ['done'] : [],
        })),
        ready: 'Write the release notes',
      });
      await tab.addScriptTag({ content: 'window.__name = (value) => value;' });
      await tab.addStyleTag({ content: '* { transition: none !important; }' });
      await tab.emulateMedia({ media: 'print' });
      const read = (selector: string): Promise<Paper> => tab.evaluate((from: string): Paper => {
        const main = document.querySelector(from) as HTMLElement;
        const origin = main.getBoundingClientRect();
        const words: Word[] = [];
        const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = (node.textContent ?? '').trim();
          const range = document.createRange();
          range.selectNodeContents(node);
          const box = range.getBoundingClientRect();
          if (!text || box.width < 2) continue;
          const style = getComputedStyle(node.parentElement!);
          words.push({
            text, x: box.x - origin.x, y: box.y - origin.y, width: box.width, height: box.height,
            look: [style.fontSize, style.fontWeight, style.fontFamily, style.color, style.fontVariantNumeric].join(' | '),
          });
        }
        // By word: the two pages hold the same columns in another order of markup. Where each stands is compared below.
        words.sort((a, b) => (a.text === b.text ? a.y - b.y : a.text < b.text ? -1 : 1));
        const view = main.querySelector('[data-task-view] > div') as HTMLElement;
        const card = view.getBoundingClientRect();
        const edge = getComputedStyle(view);
        return {
          words,
          card: {
            x: card.x - origin.x, y: card.y - origin.y, width: card.width, height: card.height,
            look: [edge.borderTopColor, edge.borderTopWidth, edge.borderTopLeftRadius, edge.backgroundColor].join(' | '),
          },
          lines: [...view.querySelectorAll('ul, li')].map((el) => `${getComputedStyle(el).borderTopWidth} ${getComputedStyle(el).borderTopColor}`),
        };
      }, selector);
      const now = await read('main[data-print-main]');
      const due: string = await tab.evaluate((iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }), PAPER_ROWS[0]!.due_date!);
      // 169's page around the same blocks, in the same place.
      await tab.evaluate(([page, view, editorClass]: [string, string, string]) => {
        const main = document.querySelector('main[data-print-main]') as HTMLElement;
        const editor = main.querySelector('.ProseMirror')!.cloneNode(true) as HTMLElement;
        editor.className = editorClass;
        editor.querySelector('[data-task-view]')!.innerHTML = view;
        const edited = [...main.querySelectorAll('p')].find((el) => /^Edited /.test(el.textContent ?? ''))!.textContent!;
        main.style.setProperty('display', 'none', 'important');
        main.insertAdjacentHTML('afterend', page);
        document.querySelector('[data-paper-edited]')!.textContent = edited;
        document.querySelector('[data-paper-body]')!.append(editor);
      }, [paperPage('Checkout redesign for the spring launch'), paperTaskView(PAPER_ROWS.map((row) => ({ ...row, due: row.due_date ? due : '' }))), PAPER_EDITOR_CLASS]);
      const before = await read('main[data-paper-169]');

      // Only the faces of 169, title and task view included.
      for (const word of now.words) assert.match(word.look, /\| (?:Inter|"Inter"), -apple-system, BlinkMacSystemFont, sans-serif \|/, `${width}: "${word.text}" is set in ${word.look}`);
      const words = (paper: Paper) => paper.words.map((word) => `${word.text} | ${word.look}`);
      assert.deepEqual(words(now), words(before), `${width}: the same words in the same look`);
      assert.ok(words(now).length >= 20, `${width}: the whole document was read (${words(now).length} words)`);
      for (const [i, word] of now.words.entries()) {
        const was = before.words[i]!;
        for (const side of ['x', 'y', 'width', 'height'] as const) assert.ok(Math.abs(word[side] - was[side]) <= 1, `${width}: "${word.text}" ${side} is ${word[side]}, was ${was[side]}`);
      }
      assert.equal(now.card.look, before.card.look, `${width}: the task view's frame`);
      for (const side of ['x', 'y', 'width', 'height'] as const) assert.ok(Math.abs(now.card[side] - before.card[side]) <= 1, `${width}: the task view's ${side} is ${now.card[side]}, was ${before.card[side]}`);
      assert.deepEqual(now.lines, before.lines, `${width}: the lines between tasks`);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('170: on touch a whole task row opens the task, 44 px tall, and its status menu stays its own', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, 390, {
      height: 844, touch: true, document: { live: false, content_json: PAPER_JSON },
      taskRows: PAPER_ROWS.map((row) => ({ id: row.id, key: row.key, title: row.title, status: row.code, assignee: null, assignee_hidden: false, priority: row.level, due_date: null, project: { id: 'pr1', name: row.project }, allowed_next_statuses: row.menu ? ['done'] : [] })),
      ready: 'Write the release notes',
    });
    // The editor's lists have a bullet and an indent. A task has neither, on screen or on paper.
    const marks = (): Promise<Array<{ marker: boolean; indent: number }>> => tab.locator('[data-task-view] li').evaluateAll((rows: HTMLElement[]) => rows.map((row) => {
      const style = window.getComputedStyle(row);
      return { marker: style.display === 'list-item' && style.listStyleType !== 'none', indent: row.getBoundingClientRect().left - row.parentElement!.getBoundingClientRect().left };
    }));
    assert.deepEqual(await marks(), [{ marker: false, indent: 0 }, { marker: false, indent: 0 }]);
    await tab.emulateMedia({ media: 'print' });
    assert.deepEqual((await marks()).map((mark) => mark.marker), [false, false]);
    await tab.emulateMedia({ media: 'screen' });
    const hits: Array<{ height: number; corners: boolean[]; menu: boolean | null }> = await tab.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-task-view] li')].map((row) => {
      row.scrollIntoView({ block: 'center' });
      const box = row.getBoundingClientRect();
      const link = row.querySelector('a')!;
      const button = row.querySelector('button[aria-haspopup]');
      const inside = button?.getBoundingClientRect();
      return {
        height: box.height,
        corners: [box.top + 3, box.bottom - 3].map((y) => link.contains(document.elementFromPoint(box.left + 20, y))),
        menu: inside ? button!.contains(document.elementFromPoint(inside.x + inside.width / 2, inside.y + inside.height / 2)) : null,
      };
    }));
    assert.equal(hits.length, 2);
    for (const hit of hits) {
      assert.ok(hit.height >= 44 - 0.5, JSON.stringify(hit));
      assert.deepEqual(hit.corners, [true, true], 'the row is the link');
    }
    assert.equal(hits[0]!.menu, true, 'the status menu is above it');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

/** Leaves the document inside the app: a link in the side menu, or the browser's Back. */
const LEAVE: Record<string, (tab: any) => Promise<void>> = {
  link: (tab) => tab.evaluate(() => (window as any).__deftRouter.push('/tasks')),
  back: (tab) => tab.goBack(),
};
const returns = (tab: any) => tab.evaluate(() => (window as any).__deftRouter.push('/d/doc1'));
const asksBeforeClosing = (tab: any): Promise<boolean> => tab.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
async function eventually(check: () => boolean | Promise<boolean>, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < end, what);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

for (const kind of ['document', 'spreadsheet'] as const) {
  test(`text typed offline in a ${kind} is there after leaving inside the app, and reaches the server`, async () => {
    const browser = await launch();
    try {
      for (const way of ['link', 'back']) for (const comesBackFirst of [true, false]) {
        const what = `${way}, ${comesBackFirst ? 'back before the connection' : 'never back'}`;
        const doc = kind === 'document' ? serverDoc('Ship the checkout redesign.').doc : sheetToYDoc(createEmptySnapshot());
        const saved = () => JSON.stringify(kind === 'document' ? yDocToJson(doc) : yDocToSnapshot(doc)).includes('Typed offline');
        let down = false;
        const { tab, errors, sockets } = await open(browser, 1280, {
          document: { live: true, content_json: undefined, kind }, collab: { mode: 'sync', doc, down: () => down }, ready: null,
        });
        const place = kind === 'document' ? tab.locator('.ProseMirror').getByText('Ship the checkout redesign.') : tab.getByRole('gridcell').first();
        await place.waitFor();
        // A page of the app before this one, for Back.
        await tab.evaluate(() => { history.replaceState(null, '', '/tasks'); history.pushState(null, '', '/d/doc1'); });

        down = true;
        await sockets.at(-1).close({ code: 1011 });
        await tab.getByText(/You’re offline\./).waitFor();
        await place.click();
        if (kind === 'document') await tab.keyboard.press('End');
        // A sheet's cell is still open for typing when the page goes.
        await tab.keyboard.type('Typed offline');
        await LEAVE[way]!(tab);
        await tab.getByText('Another page').waitFor();
        assert.equal(await asksBeforeClosing(tab), true, `${what}: the tab still asks before it closes`);

        if (comesBackFirst) {
          await returns(tab);
          await tab.locator(kind === 'document' ? '.ProseMirror' : '[role="grid"]').getByText('Typed offline').first().waitFor();
          assert.equal(saved(), false, `${what}: shown before the server has it`);
        }
        down = false;
        await eventually(saved, `${what}: the server has it`, 30_000);
        await eventually(async () => !(await asksBeforeClosing(tab)), `${what}: confirmed, so nothing is asked`);
        if (!comesBackFirst) {
          await tab.waitForTimeout(200);
          const opened = sockets.length;
          await returns(tab);
          await eventually(() => sockets.length === opened + 1, `${what}: the connection was closed once confirmed`);
          await tab.locator(kind === 'document' ? '.ProseMirror' : '[role="grid"]').getByText('Typed offline').first().waitFor();
        }
        assert.deepEqual(errors, []);
        await tab.close();
      }
    } finally {
      await browser.close();
    }
  });
}

/** Typed offline in a page of the app with its side menu. `left`: the person went on to another page by a link. */
async function typedOffline(browser: any, kind: 'document' | 'spreadsheet', { width = 1280, left = true, typed = 'Typed offline' } = {}) {
  const doc = kind === 'document' ? serverDoc('Ship the checkout redesign.').doc : sheetToYDoc(createEmptySnapshot());
  const times = () => JSON.stringify(kind === 'document' ? yDocToJson(doc) : yDocToSnapshot(doc)).split('Typed offline').length - 1;
  const state = { down: false };
  const opened = await open(browser, width, {
    document: { live: true, content_json: undefined, kind }, collab: { mode: 'sync', doc, down: () => state.down }, ready: null, sideMenu: true,
  });
  const { tab, sockets } = opened;
  await tab.route('**/api/auth/{login,me}', (route: any) => {
    const next = token({ id: 'next', org_id: 'org', sid: 'next-session', jti: 'n1' });
    const person = (id: string, name: string) => ({ user: { id, name, email: `${id}@example.test`, timezone: 'UTC', role: 'member' }, org: { id: 'org', name: 'Acme', slug: 'acme' } });
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(route.request().url().endsWith('/login') ? { accessToken: next, refreshToken: next }
      : route.request().headers().authorization?.endsWith(next) ? person('next', 'Next') : person('viewer', 'Viewer')) });
  });
  const place = kind === 'document' ? tab.locator('.ProseMirror').getByText('Ship the checkout redesign.') : tab.getByRole('gridcell').first();
  await place.waitFor();
  state.down = true;
  await sockets.at(-1).close({ code: 1011 });
  await tab.getByText(/You’re offline\./).waitFor();
  if (typed) {
    await place.click();
    if (kind === 'document') await tab.keyboard.press('End');
    await tab.keyboard.type(typed);
  }
  if (left) {
    await LEAVE.link!(tab);
    await tab.getByText('Another page').waitFor();
  }
  return { ...opened, state, times, logOut: async () => {
    if (width < 768) await tab.evaluate(() => (window as any).__deftOpenMenu());
    await tab.locator('aside').getByRole('button', { name: 'More options', exact: true }).click();
    await tab.getByRole('menuitem', { name: 'Log out' }).click();
  } };
}
const logOutQuestion = (tab: any) => tab.getByRole('dialog', { name: 'Log out without saving?' });
const nobody = (tab: any) => tab.getByRole('button', { name: 'Nobody', exact: true });

for (const kind of ['document', 'spreadsheet'] as const) {
  test(`Log out with a line of a ${kind} that waits asks first; Stay, or Escape, keeps the line, and it is saved once`, async () => {
    const browser = await launch();
    try {
      for (const left of [true, false]) {
        const { tab, errors, state, times, logOut, requests } = await typedOffline(browser, kind, { left });
        await logOut();
        const question = logOutQuestion(tab);
        await question.getByText('The change in “Launch spec” is not saved yet. If you log out now, you may lose what is not saved.').waitFor();
        assert.ok(!(await question.textContent()).includes('Typed offline'));
        await tab.waitForFunction(() => document.activeElement?.textContent === 'Stay');
        await tab.keyboard.press('Enter');
        await question.waitFor({ state: 'detached' });
        await logOut();
        await question.waitFor();
        await tab.keyboard.press('Escape');
        await question.waitFor({ state: 'detached' });
        assert.equal(await tab.getByRole('button', { name: 'Here: Viewer' }).count(), 1);
        assert.equal(requests.filter((one) => one.path === '/api/auth/logout').length, 0);
        // Asked again, and saved while the question is open: it says so, and then Log out asks nothing more.
        await logOut();
        await question.waitFor();
        state.down = false;
        await eventually(() => times() === 1, 'the server has it', 40_000);
        await question.getByText('Everything is saved now.').waitFor();
        await question.getByRole('button', { name: 'Log out anyway' }).click();
        await nobody(tab).waitFor();
        assert.equal(times(), 1);
        assert.deepEqual(errors, []);
        await tab.close();
      }
    } finally {
      await browser.close();
    }
  });

  test(`Log out without the line of a ${kind} that waits ends the session, and the next person gets nothing of it`, async () => {
    const browser = await launch();
    try {
      const { tab, errors, state, times, logOut, sockets } = await typedOffline(browser, kind, { width: kind === 'document' ? 390 : 1280 });
      await logOut();
      const question = logOutQuestion(tab);
      for (const name of ['Stay', 'Log out anyway']) assert.ok(await inside(tab, question.getByRole('button', { name })), name);
      if (process.env.DEFT_TEST_SHOTS) await tab.screenshot({ path: path.join(process.env.DEFT_TEST_SHOTS, `log-out-${kind}.png`) });
      await question.getByRole('button', { name: 'Log out anyway' }).click();
      await nobody(tab).waitFor();
      assert.equal(await asksBeforeClosing(tab), false);
      state.down = false;
      await nobody(tab).click();
      await tab.getByRole('button', { name: 'Here: Next' }).waitFor();
      const before = sockets.length;
      await tab.waitForTimeout(3_000);
      assert.deepEqual([times(), sockets.length], [0, before]);
      assert.equal(await tab.getByText(/Typed offline|Launch spec/).count(), 0);
      await logOut();
      await nobody(tab).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });
}

test('Log out with nothing that waits asks nothing, and neither does a session that ends in another tab', async () => {
  const browser = await launch();
  try {
    const plain = await typedOffline(browser, 'document', { typed: '' });
    await plain.logOut();
    await nobody(plain.tab).waitFor();
    assert.equal(await logOutQuestion(plain.tab).count(), 0);
    await plain.tab.close();

    const { tab, times, state } = await typedOffline(browser, 'document');
    assert.equal(await asksBeforeClosing(tab), true);
    // To this page a frame of the same address is another tab: it hears what that one does to the stored session.
    await tab.evaluate(() => { const other = document.body.appendChild(document.createElement('iframe')); other.contentWindow!.localStorage.clear(); });
    await nobody(tab).waitFor();
    assert.deepEqual([await logOutQuestion(tab).count(), await asksBeforeClosing(tab)], [0, false]);
    state.down = false;
    await tab.waitForTimeout(2_000);
    assert.equal(times(), 0);
  } finally {
    await browser.close();
  }
});

test('a document that is offline does not say that it was edited just now', async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('Ship the checkout redesign.');
    let down: boolean | number = false;
    const { tab, sockets } = await open(browser, 1280, {
      document: { live: true, content_json: undefined, last_edited_at: new Date().toISOString() }, collab: { mode: 'sync', doc, down: () => down },
    });
    await tab.locator('.ProseMirror').getByText('Ship the checkout redesign.').waitFor();
    const edited = tab.getByText(/^Edited just now/);
    await edited.waitFor();
    down = true;
    await sockets.at(-1).close({ code: 1011 });
    await tab.getByText(/You’re offline\./).waitFor();
    assert.equal(await edited.count(), 0);
    down = false;
    await tab.getByText(/You’re offline\./).waitFor({ state: 'detached', timeout: 40_000 });
    await edited.or(tab.getByText(/^Edited 1m ago/)).waitFor();
  } finally {
    await browser.close();
  }
});

test('leaving a document with nothing typed keeps no connection, and neither does lost access or signing out', async () => {
  const browser = await launch();
  try {
    for (const after of ['nothing', 'no access', 'signed out'] as const) {
      const { doc } = serverDoc('Ship the checkout redesign.');
      let down: boolean | number = false;
      const { tab, sockets } = await open(browser, 1280, {
        document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc, down: () => down },
      });
      await tab.locator('.ProseMirror').getByText('Ship the checkout redesign.').waitFor();
      down = true;
      await sockets.at(-1).close({ code: 1011 });
      await tab.getByText(/You’re offline\./).waitFor();
      if (after !== 'nothing') {
        await tab.locator('.ProseMirror').getByText('Ship the checkout redesign.').click();
        await tab.keyboard.type('Typed offline');
      }
      await LEAVE.link!(tab);
      await tab.getByText('Another page').waitFor();
      if (after === 'no access') down = 4403;
      if (after === 'signed out') await tab.evaluate(() => localStorage.clear());
      await eventually(async () => !(await asksBeforeClosing(tab)), `${after}: nothing is asked`);
      // The reconnecting stops: at most the try on its way still opens.
      await tab.waitForTimeout(after === 'signed out' ? 6_000 : 500);
      const settled = sockets.length;
      await tab.waitForTimeout(3_000);
      assert.equal(sockets.length, settled, `${after}: no further tries`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('words typed offline that can’t be saved after the page has closed are said, with the document’s name, and can be copied where it can be read', async () => {
  const browser = await launch();
  try {
    for (const [end, copies] of [[{ code: 4503, reason: 'paused' }, true], [{ code: 4413, reason: '' }, true], [{ code: 4403, reason: '' }, false]] as const) {
      const { doc } = serverDoc('Ship the checkout redesign.');
      let down: boolean | { code: number; reason: string } = false;
      const { tab, errors, sockets } = await open(browser, 1280, {
        document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc, down: () => down }, permissions: ['clipboard-read', 'clipboard-write'],
      });
      down = true;
      await sockets.at(-1).close({ code: 1011 });
      await tab.getByText(/You’re offline\./).waitFor();
      await tab.locator('.ProseMirror').getByText('Ship the checkout redesign.').click();
      await tab.keyboard.press('End');
      await tab.keyboard.type(' Typed offline.');
      await LEAVE.link!(tab);
      await tab.getByText('Another page').waitFor();
      const said = tab.getByRole('region', { name: 'Messages' }).getByRole('alert');
      assert.equal(await said.count(), 0, 'nothing is lost yet');
      down = end;
      await said.getByText('The last changes to “Launch spec” were not saved, and can’t be saved any more.').waitFor({ timeout: 40_000 });
      assert.equal(await asksBeforeClosing(tab), false, 'nothing is kept');
      const copy = said.getByRole('button', { name: 'Copy its text' });
      assert.equal(await copy.count(), copies ? 1 : 0, String(end.code));
      if (copies) {
        await copy.click();
        await said.waitFor({ state: 'detached' });
        assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), 'Ship the checkout redesign. Typed offline.');
      }
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('words typed offline, with the right to edit gone at the next connection, are said with the page still open, and can be copied', async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('Ship the checkout redesign.');
    let down = false;
    const collab: Collab = { mode: 'sync', doc, down: () => down };
    const { tab, errors, sockets } = await open(browser, 1280, {
      document: { live: true, content_json: undefined }, collab, permissions: ['clipboard-read', 'clipboard-write'],
    });
    down = true;
    await sockets.at(-1).close({ code: 1011 });
    await tab.getByText(/You’re offline\./).waitFor();
    await tab.locator('.ProseMirror').getByText('Ship the checkout redesign.').click();
    await tab.keyboard.press('End');
    await tab.keyboard.type(' Typed offline.');
    collab.scope = 'readonly';
    down = false;
    const said = tab.getByRole('region', { name: 'Messages' }).getByRole('alert');
    await said.getByText('The last changes to “Launch spec” were not saved, and can’t be saved any more.').waitFor({ timeout: 40_000 });
    assert.equal(await tab.locator('.ProseMirror').isVisible(), true, 'the page is still there');
    assert.equal(await asksBeforeClosing(tab), true, 'closing the tab asks');
    await said.getByRole('button', { name: 'Copy its text' }).click();
    await said.waitFor({ state: 'detached' });
    assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), 'Ship the checkout redesign. Typed offline.');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('where the browser refuses to copy, the text of the lost changes is shown to copy by hand, and goes with the access to the document', async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('Ship the checkout redesign.');
    let down: boolean | { code: number; reason: string } = false;
    let gone = false;
    const { tab, errors, sockets } = await open(browser, 1280, {
      document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc, down: () => down },
      content: () => (gone ? { status: 404, body: { error: 'Document not found', code: 'NOT_FOUND' } } : { status: 200, body: { document: { ...DOCUMENT, live: true } } }),
    });
    await tab.evaluate(() => {
      document.execCommand = () => false;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    });
    down = true;
    await sockets.at(-1).close({ code: 1011 });
    await tab.getByText(/You’re offline\./).waitFor();
    await tab.locator('.ProseMirror').getByText('Ship the checkout redesign.').click();
    await tab.keyboard.press('End');
    await tab.keyboard.type(' Typed offline.');
    down = { code: 4503, reason: 'paused' };
    const said = tab.getByRole('region', { name: 'Messages' }).getByRole('alert');
    await said.getByRole('button', { name: 'Copy its text' }).click({ timeout: 40_000 });
    const byHand = tab.getByRole('textbox', { name: 'Text to copy' });
    assert.equal(await byHand.inputValue(), 'Ship the checkout redesign. Typed offline.');
    assert.equal(await said.count(), 1, 'the message stays: nothing is copied yet');
    gone = true;
    // The stored copy is read again every 15 seconds.
    await byHand.waitFor({ state: 'detached', timeout: 40_000 });
    assert.equal(await tab.getByText('Typed offline.').count(), 0);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('the text of the lost changes is copied once the server was asked whether the document may still be read, and with no answer', async () => {
  const browser = await launch();
  try {
    for (const answer of [200, 'no answer', 503, 403, 404] as const) {
      const { doc } = serverDoc('Ship the checkout redesign.');
      let down: boolean | { code: number; reason: string } = false;
      const { tab, errors, sockets } = await open(browser, 1280, {
        document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc, down: () => down }, permissions: ['clipboard-read', 'clipboard-write'],
      });
      down = true;
      await sockets.at(-1).close({ code: 1011 });
      await tab.getByText(/You’re offline\./).waitFor();
      await tab.locator('.ProseMirror').getByText('Ship the checkout redesign.').click();
      await tab.keyboard.press('End');
      await tab.keyboard.type(' Typed offline.');
      await LEAVE.link!(tab);
      await tab.getByText('Another page').waitFor();
      down = { code: 4503, reason: 'paused' };
      const said = tab.getByRole('region', { name: 'Messages' }).getByRole('alert');
      const copy = said.getByRole('button', { name: 'Copy its text' });
      await copy.waitFor({ timeout: 40_000 });
      await tab.evaluate(() => navigator.clipboard.writeText('Before'));
      const asked: string[] = [];
      await tab.route(`${ORIGIN}/api/documents/**`, (route: any) => {
        asked.push(new URL(route.request().url()).pathname);
        return answer === 'no answer' ? route.abort() : route.fulfill({ status: answer, contentType: 'application/json', body: JSON.stringify(answer === 200 ? { document: DOCUMENT } : { error: 'x', code: 'X' }) });
      });
      await copy.click();
      await said.waitFor({ state: 'detached' });
      const refused = answer === 403 || answer === 404;
      assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), refused ? 'Before' : 'Ship the checkout redesign. Typed offline.', String(answer));
      assert.deepEqual(asked, ['/api/documents/doc1'], `${answer}: asked once`);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

for (const kind of ['document', 'spreadsheet'] as const) {
  test(`a ${kind} open while its workspace is paused says once what was not saved, with the text to copy`, async () => {
    const browser = await launch();
    try {
      for (const typed of [true, false]) {
        const doc = kind === 'document' ? serverDoc('Ship the checkout redesign.').doc : sheetToYDoc(createEmptySnapshot());
        const snapshot = createEmptySnapshot();
        let down: boolean | { code: number; reason: string } = false;
        const { tab, errors, sockets } = await open(browser, 1280, {
          document: { live: true, content_json: undefined, kind }, collab: { mode: 'sync', doc, down: () => down }, ready: null, permissions: ['clipboard-read', 'clipboard-write'],
          content: () => ({ status: 200, body: { document: { ...DOCUMENT, live: true, kind, sheet: { snapshot, computed: evaluateSheet(snapshot), row_count: 1, col_count: 1, populated_cell_count: 0 } } } }),
        });
        const place = kind === 'document' ? tab.locator('.ProseMirror').getByText('Ship the checkout redesign.') : tab.getByRole('gridcell').first();
        await place.waitFor();
        const paused = { code: 4503, reason: 'paused' };
        if (kind === 'document') {
          down = true;
          await sockets.at(-1).close({ code: 1011 });
          await tab.getByText(/You’re offline\./).waitFor();
        }
        await place.click();
        if (kind === 'document') await tab.keyboard.press('End');
        // A sheet's cell is still open for typing when the workspace is paused.
        if (typed) await tab.keyboard.type(' Typed last.');
        down = paused;
        if (kind === 'spreadsheet') await sockets.at(-1).close(paused);
        await tab.getByText('This workspace is paused.').waitFor({ timeout: 40_000 });
        const said = tab.getByRole('region', { name: 'Messages' }).getByRole('alert');
        if (!typed) {
          await tab.waitForTimeout(3_000);
          assert.equal(await said.count(), 0, 'nothing unsaved: nothing is said');
          await tab.close();
          continue;
        }
        await said.getByText('The last changes to “Launch spec” were not saved, and can’t be saved any more.').waitFor();
        assert.equal(await said.count(), 1);
        await said.getByRole('button', { name: 'Copy its text' }).click();
        await said.waitFor({ state: 'detached' });
        const copied = await tab.evaluate(() => navigator.clipboard.readText());
        assert.equal(copied.trim(), kind === 'document' ? 'Ship the checkout redesign. Typed last.' : 'Typed last.');
        await LEAVE.link!(tab);
        await tab.getByText('Another page').waitFor();
        await tab.waitForTimeout(300);
        assert.equal(await said.count(), 0, 'not again on leaving');
        assert.deepEqual(errors, []);
        await tab.close();
      }
    } finally {
      await browser.close();
    }
  });
}

test('a paused document whose read is refused offers none of its text any more, said already or not', async () => {
  const browser = await launch();
  try {
    for (const [saidFirst, status] of [[true, 403], [false, 404]] as const) {
      const { doc } = serverDoc('Ship the checkout redesign.');
      let down: boolean | { code: number; reason: string } = false;
      let refused = false;
      const { tab, errors, sockets } = await open(browser, 1280, {
        document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc, down: () => down },
        content: () => (refused ? { status, body: { error: 'Document not found', code: 'NOT_FOUND' } } : { status: 200, body: { document: { ...DOCUMENT, live: true } } }),
      });
      down = true;
      await sockets.at(-1).close({ code: 1011 });
      await tab.getByText(/You’re offline\./).waitFor();
      await tab.locator('.ProseMirror').getByText('Ship the checkout redesign.').click();
      await tab.keyboard.press('End');
      await tab.keyboard.type(' Typed offline.');
      refused = !saidFirst;
      down = { code: 4503, reason: 'paused' };
      const copy = tab.getByRole('button', { name: 'Copy its text' });
      if (saidFirst) {
        await copy.waitFor({ timeout: 40_000 });
        refused = true;
      }
      // The stored copy is read again every 15 seconds.
      await tab.getByText('You don\'t have access to this document').waitFor({ timeout: 40_000 });
      for (let i = 0; i < 25; i += 1) {
        assert.equal(await copy.count(), 0, `${status}: no text is offered`);
        await tab.waitForTimeout(100);
      }
      assert.equal(await tab.getByRole('region', { name: 'Messages' }).getByRole('alert').count(), saidFirst ? 0 : 1);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('a cell open for typing when the sheet’s read is refused is said to be lost, without its text', async () => {
  const browser = await launch();
  try {
    let refused = false;
    const { tab, errors } = await open(browser, 1280, {
      document: { live: true, content_json: undefined, kind: 'spreadsheet' }, collab: { mode: 'sync', doc: sheetToYDoc(createEmptySnapshot()) }, ready: null,
      documentReply: () => (refused ? { status: 403, body: { error: 'Document not found', code: 'NOT_FOUND' } }
        : { status: 200, body: { document: { ...DOCUMENT, live: true, content_json: undefined, kind: 'spreadsheet' } } }),
    });
    await tab.getByRole('gridcell').first().click();
    await tab.keyboard.type('Typed last');
    refused = true;
    await tab.waitForTimeout(5_500);
    await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
    await tab.getByText('You don\'t have access to this document').waitFor();
    await tab.getByRole('region', { name: 'Messages' }).getByRole('alert').getByText(/were not saved/).waitFor();
    assert.equal(await tab.getByRole('button', { name: 'Copy its text' }).count(), 0);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('a blank document takes the first words at once, and Enter in the title goes on to the text', async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('');
    const { tab, errors } = await open(browser, 1280, { document: { live: true, content_json: undefined, title: 'Untitled' }, collab: { mode: 'sync', doc }, ready: null });
    await tab.waitForFunction(() => document.activeElement?.classList.contains('ProseMirror'));
    await tab.keyboard.type('First words');
    await eventually(() => JSON.stringify(yDocToJson(doc)).includes('First words'), 'the words are in the document');
    await tab.getByRole('textbox', { name: 'Document title' }).click();
    await tab.keyboard.press('Enter');
    await tab.keyboard.type('Zero. ');
    await eventually(() => JSON.stringify(yDocToJson(doc)).includes('Zero. First words'), 'at the start of the text');
    assert.deepEqual(errors, []);
    await tab.close();

    const written = await open(browser, 1280, { document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc: serverDoc('Ship the checkout redesign.').doc } });
    await written.tab.waitForTimeout(500);
    assert.equal(await written.tab.evaluate(() => document.activeElement === document.body), true, 'a written document does not take the cursor');
    await written.tab.close();
  } finally {
    await browser.close();
  }
});

test('the Enter that accepts a word of an input method in the title leaves the cursor there', async () => {
  const browser = await launch();
  try {
    const { tab, errors, requests } = await open(browser, 1280, { document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc: serverDoc('Ship the checkout redesign.').doc } });
    const title = tab.getByRole('textbox', { name: 'Document title' });
    await title.fill('計画');
    for (const key of [{ isComposing: true, keyCode: 13 }, { isComposing: false, keyCode: 229 }]) {
      const kept = await title.evaluate((field: HTMLElement, more: object) =>
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...more })) && document.activeElement === field, key);
      assert.equal(kept, true, JSON.stringify(key));
    }
    assert.equal(requests.filter(({ method }) => method === 'PATCH').length, 0, 'not saved yet');
    await title.press('Enter');
    await eventually(() => requests.some(({ method, body }) => method === 'PATCH' && (body as any)?.title === '計画'), 'the next Enter saves it');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('on a touch screen a blank document leaves the keyboard closed; a tap opens it', async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('');
    const { tab, errors } = await open(browser, 390, { document: { live: true, content_json: undefined, title: 'Untitled' }, collab: { mode: 'sync', doc }, ready: null, touch: true, mobile: true });
    const text = tab.locator('.ProseMirror');
    await text.waitFor();
    await tab.waitForTimeout(600);
    assert.equal(await tab.evaluate(() => matchMedia('(pointer: coarse)').matches), true);
    assert.equal(await tab.evaluate(() => document.activeElement === document.body), true, 'no field has the cursor');
    await text.tap();
    await tab.keyboard.type('First words');
    await eventually(() => JSON.stringify(yDocToJson(doc)).includes('First words'), 'the words are in the document');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('Enter in the title saves it and goes straight on to the text; where the text can’t be edited it only saves', async () => {
  const browser = await launch();
  try {
    for (const scope of ['read-write', 'readonly'] as const) {
      const { doc } = serverDoc('Ship the checkout redesign.');
      const { tab, errors, requests } = await open(browser, 390, { document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc, scope }, touch: true, mobile: true });
      const title = tab.getByRole('textbox', { name: 'Document title' });
      await title.tap();
      await tab.evaluate(() => document.addEventListener('focusout', (event) => {
        const next = event.relatedTarget as Element | null;
        ((window as any).wentTo ??= []).push(next ? next.classList.contains('ProseMirror') : null);
      }));
      await title.fill('Launch plan');
      await tab.keyboard.press('Enter');
      await eventually(() => requests.some(({ method, body }) => method === 'PATCH' && (body as any)?.title === 'Launch plan'), `${scope}: the title is saved`);
      assert.equal(requests.filter(({ method }) => method === 'PATCH').length, 1);
      await tab.waitForTimeout(100);
      assert.equal(await tab.evaluate(() => document.activeElement?.classList.contains('ProseMirror')), scope === 'read-write', scope);
      assert.deepEqual(await tab.evaluate(() => (window as any).wentTo), [scope === 'read-write' ? true : null], `${scope}: nothing between the title and the text`);
      if (scope === 'read-write') {
        await tab.keyboard.type('Zero. ');
        await eventually(() => JSON.stringify(yDocToJson(doc)).includes('Zero. Ship'), 'at the start of the text');
      }
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

/** Text above and below a table of `rows` rows, long enough to scroll it out of view either way. */
function tableDoc(rows = 3): Y.Doc {
  const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
  const lines = (what: string) => Array.from({ length: 40 }, (_, i) => paragraph(`${what} ${i + 1}`));
  const cell = (text: string) => ({ type: 'tableCell', content: [paragraph(text)] });
  return jsonToYDoc({ type: 'doc', content: [...lines('Above'), {
    type: 'table', content: Array.from({ length: rows }, (_, row) => ({ type: 'tableRow', content: [cell(`Cell ${row + 1}`), cell('Two')] })),
  }, ...lines('Below')] } as never);
}

test('the table bar shows only while its table is in view, under the formatting bar, and never to a reader', async () => {
  const browser = await launch();
  try {
    for (const width of [1280, 390]) {
      const touch = width === 390;
      const { tab, errors } = await open(browser, width, { document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc: tableDoc() }, ready: 'Cell 1', touch, mobile: touch });
      // As in the app: the page has the window's height, and the document scrolls in it.
      await tab.addStyleTag({ content: '#root { display: flex; height: 100vh }' });
      const bar = tab.getByRole('toolbar', { name: 'Table' });
      const table = tab.locator('.ProseMirror table');
      /** Scrolls so that the table's `edge` stands at `at`, measured from the top of the window. */
      const put = async (edge: 'top' | 'bottom', at: number) => {
        await table.evaluate((element: Element, [side, y]: ['top' | 'bottom', number]) => { element.closest('main')!.scrollTop += element.getBoundingClientRect()[side] - y; }, [edge, at]);
        await tab.waitForTimeout(100);
      };
      await tab.getByText('Cell 2').scrollIntoViewIfNeeded();
      await tab.getByText('Cell 2').click();
      await bar.waitFor();
      const formats = await tab.getByTestId('document-toolbar').boundingBox();
      const under = formats!.y + formats!.height;
      await put('bottom', under + 60);
      assert.equal(await bar.isVisible(), true, `${width}: its last rows are in view`);
      assert.ok((await bar.boundingBox())!.y >= under, `${width}: below the formatting bar`);
      await put('bottom', under - 4);
      assert.equal(await bar.isVisible(), false, `${width}: the table is above`);
      await put('top', 805);
      assert.equal(await bar.isVisible(), false, `${width}: the table is below the window`);
      await put('top', 400);
      assert.equal(await bar.isVisible(), true, `${width}: back in view`);
      assert.equal(await inside(tab, bar), true);
      assert.deepEqual(errors, []);
      await tab.close();

      const reader = await open(browser, width, { document: { live: true, content_json: undefined, role: 'view' }, collab: { mode: 'sync', doc: tableDoc(), scope: 'readonly' }, ready: 'Cell 1', touch, mobile: touch });
      await reader.tab.getByText('Cell 2').scrollIntoViewIfNeeded();
      await reader.tab.getByText('Cell 2').click();
      await reader.tab.waitForTimeout(300);
      assert.equal(await reader.tab.getByRole('toolbar').count(), 0, `${width}: a reader has no bar`);
      await reader.tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('the table bar stays inside the text beside an open panel and above what stands under the page', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, 1280, { document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc: tableDoc(40) }, ready: 'Cell 40' });
    // The page ends above the window's end, as over a phone's tab bar.
    await tab.addStyleTag({ content: '#root { display: flex; height: calc(100vh - 80px) }' });
    await tab.getByText('Cell 20', { exact: true }).scrollIntoViewIfNeeded();
    await tab.getByText('Cell 20', { exact: true }).click();
    const bar = tab.getByRole('toolbar', { name: 'Table' });
    await bar.waitFor();
    const within = async (what: string) => {
      await tab.waitForTimeout(200);
      const [box, area] = [(await bar.boundingBox())!, (await tab.locator('main').boundingBox())!];
      assert.ok(box.y + box.height <= area.y + area.height, `${what}: ${JSON.stringify({ box, area })}`);
      assert.ok(box.x >= area.x && box.x + box.width <= area.x + area.width, `${what}: ${JSON.stringify({ box, area })}`);
      return box;
    };
    await within('the text alone');
    await tab.getByRole('button', { name: 'History' }).click();
    await tab.getByRole('complementary', { name: 'Document panel' }).waitFor();
    await within('beside History');
    for (const width of [1100, 1024, 900]) {
      await tab.setViewportSize({ width, height: 800 });
      await within(String(width));
    }
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('the table bar stays between the edges of a narrow page when History opens beside it', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, 1040, { document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc: tableDoc() }, ready: 'Cell 1' });
    // As in the app: a side menu stands left of the page.
    await tab.addStyleTag({ content: '#root { display: flex; height: 100vh; padding-left: 260px }' });
    await tab.getByText('Cell 2', { exact: true }).scrollIntoViewIfNeeded();
    await tab.getByText('Cell 2', { exact: true }).click();
    const bar = tab.getByRole('toolbar', { name: 'Table' });
    await bar.waitFor();
    for (const pressed of ['opened', 'closed', 'opened again']) {
      await tab.getByRole('button', { name: 'History' }).click();
      const panel = tab.getByRole('complementary', { name: 'Document panel' });
      await panel.waitFor({ state: pressed === 'closed' ? 'detached' : 'visible' });
      // Nothing scrolls and nothing is typed: only the text area has another size.
      await tab.waitForTimeout(300);
      const [box, area] = [(await bar.boundingBox())!, (await tab.locator('main').boundingBox())!];
      assert.ok(box.x >= area.x && box.x + box.width <= area.x + area.width, `${pressed}: ${JSON.stringify({ box, area })}`);
    }
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('the last row or column takes the table with it, and its bar, and the text stays', async () => {
  const browser = await launch();
  try {
    for (const [name, presses] of [['Delete row', 3], ['Delete column', 2]] as const) {
      const doc = tableDoc();
      const { tab, errors } = await open(browser, 1280, { document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc }, ready: 'Cell 1' });
      await tab.getByText('Cell 2').scrollIntoViewIfNeeded();
      await tab.getByText('Cell 2').click();
      const bar = tab.getByRole('toolbar', { name: 'Table' });
      for (let press = 1; press <= presses; press += 1) {
        assert.equal(await tab.locator('.ProseMirror table').count(), 1, `${name}, before press ${press}`);
        await bar.getByRole('button', { name, exact: true }).click();
      }
      await tab.locator('.ProseMirror table').waitFor({ state: 'detached' });
      await bar.waitFor({ state: 'detached' });
      await eventually(() => !JSON.stringify(yDocToJson(doc)).includes('Cell'), `${name}: gone for everyone`);
      assert.equal(JSON.stringify(yDocToJson(doc)).match(/(Above|Below) \d+/g)!.length, 80);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('the bar of a table inside a table stands at the one its buttons work in, and the other one stays', async () => {
  const browser = await launch();
  try {
    const words = (text: string): Made => ({ type: 'paragraph', content: [text] });
    const table = (...rows: Made[][][]): Made => ({ type: 'table', content: rows.map((cells) => ({ type: 'tableRow', content: cells.map((content) => ({ type: 'tableCell', content })) })) });
    const column = table([[words('In 1')]], [[words('In 2')]]);
    for (const [name, inner] of [['Delete column', column], ['Delete row', table([[words('In 1')], [words('In 2')]])], ['Delete table', column]] as const) {
      const doc = new Y.Doc();
      doc.getXmlFragment('default').insert(0, [words('Before'), table([[words('A1')], [words('B1'), inner]], [[words('A2')], [words('B2')]]), words('After')].map(yElement));
      const { tab, errors } = await open(browser, 1280, { document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc }, ready: 'After' });
      const left = () => JSON.stringify(yDocToJson(doc)).match(/"text":"[^"]*"/g)!.map((text) => text.slice(8, -1)).join();
      const bar = tab.getByRole('toolbar', { name: 'Table' });
      if (name === 'Delete table') {
        // From a table to the words after it: none of the buttons has a table to work in.
        await tab.getByText('In 1', { exact: true }).click();
        await bar.waitFor();
        await tab.getByText('After', { exact: true }).click({ modifiers: ['Shift'] });
        await tab.waitForFunction(() => {
          const { selection } = (document.querySelector('.ProseMirror') as any).editor.state;
          return selection.$anchor.parent.textContent === 'In 1' && selection.$head.parent.textContent === 'After';
        }, undefined, { timeout: 3_000 });
        await bar.waitFor({ state: 'detached', timeout: 3_000 });
      }
      await tab.getByText('A1', { exact: true }).click();
      // The cursor itself: the words chosen before, up to those after the table, count as in a table too.
      await tab.waitForFunction(() => {
        const { selection } = (document.querySelector('.ProseMirror') as any).editor.state;
        return selection.empty && selection.$head.parent.textContent === 'A1';
      });
      // All of the next cell is chosen: from its words to the end of the table in it.
      await tab.keyboard.press('Tab');
      await tab.waitForFunction(() => {
        const [at, box] = ['.ProseMirror td table', '[role="toolbar"][aria-label="Table"]'].map((name) => document.querySelector(name)?.getBoundingClientRect());
        return !!at && !!box && Math.abs(box.top - at.bottom - 6) < 2 && Math.abs(box.left - at.left) < 2;
      }, undefined, { timeout: 3_000 });
      await bar.getByRole('button', { name, exact: true }).click();
      await eventually(() => left() === 'Before,A1,B1,A2,B2,After', name, 3_000).catch(() => assert.equal(left(), 'Before,A1,B1,A2,B2,After', name));
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('a toggle opens and closes in the read-only copy and for a reader, and changes nothing', async () => {
  const browser = await launch();
  try {
    const content = { type: 'doc', content: [{ type: 'details', attrs: { open: false }, content: [
      { type: 'detailsSummary', content: [{ type: 'text', text: 'Notes' }] },
      { type: 'detailsContent', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Kept inside' }] }] },
    ] }] };
    const doc = jsonToYDoc(content as never);
    const before = JSON.stringify(yDocToJson(doc));
    for (const options of [
      { document: { live: false, content_json: content } },
      { document: { live: true, content_json: undefined, role: 'view' }, collab: { mode: 'sync', doc, scope: 'readonly' } as Collab },
    ]) for (const width of [1280, 390]) {
      const { tab, errors, requests } = await open(browser, width, { ...options, ready: 'Notes', touch: width === 390, mobile: width === 390 });
      const inner = tab.getByText('Kept inside');
      assert.equal(await inner.isVisible(), false);
      await tab.getByRole('button', { name: 'Open toggle' }).click();
      await inner.waitFor();
      const arrow = tab.getByRole('button', { name: 'Close toggle' });
      assert.equal(await arrow.getAttribute('aria-expanded'), 'true');
      await arrow.focus();
      await tab.keyboard.press('Enter');
      await inner.waitFor({ state: 'hidden' });
      assert.ok(requests.every(({ method, path: address }) => method === 'GET' || !address.startsWith('/api/documents')), 'nothing is written');
      assert.equal(JSON.stringify(yDocToJson(doc)), before);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('a table has a bar that adds and deletes rows and columns, on a desktop and a phone', async () => {
  const browser = await launch();
  try {
    for (const width of [1280, 390]) {
      const { doc } = serverDoc('Ship the checkout redesign.');
      const { tab, errors } = await open(browser, width, { document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc }, touch: width === 390 });
      const text = tab.locator('.ProseMirror');
      await text.getByText('Ship the checkout redesign.').click();
      const bar = tab.getByRole('toolbar', { name: 'Table' });
      assert.equal(await bar.count(), 0, 'no table, no bar');
      if (width === 390) await tab.getByRole('button', { name: 'Format' }).click();
      await tab.getByRole('button', { name: 'Table', exact: true }).click();
      await bar.waitFor();
      const size = async () => [await text.locator('tr').count(), await text.locator('tr').first().locator('th, td').count()];
      const press = async (name: string, expected: number[]) => {
        await bar.getByRole('button', { name, exact: true }).click();
        assert.deepEqual(await size(), expected, `${width}: ${name}`);
      };
      assert.deepEqual(await size(), [3, 3]);
      await press('Add row', [4, 3]);
      await press('Add column', [4, 4]);
      assert.equal(await inside(tab, bar), true, `${width}: the bar is on screen`);
      const [table, box] = [await text.locator('table').boundingBox(), await bar.boundingBox()];
      assert.ok(box!.y >= table!.y + table!.height, `${width}: below the table`);
      if (width === 390) for (const button of await bar.getByRole('button').all()) assert.ok((await tapSize(button)).height >= 44, 'a finger’s size');
      await press('Delete row', [3, 4]);
      await press('Delete column', [3, 3]);
      await bar.getByRole('button', { name: 'Delete table' }).click();
      await bar.waitFor({ state: 'detached' });
      assert.equal(await text.locator('table').count(), 0);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

// A document another program wrote may hold values the editor never writes (@deft/doc-schema's plain-values.ts).
type Made = { type: string; attrs?: Record<string, unknown>; content?: Array<Made | string>; link?: unknown };
function yElement(made: Made | string): Y.XmlElement | Y.XmlText {
  if (typeof made === 'string') { const text = new Y.XmlText(); text.insert(0, made); return text; }
  if (made.type === 'link') { const text = new Y.XmlText(); text.insert(0, 'linked words', { link: { href: made.link } }); return text; }
  const element = new Y.XmlElement(made.type);
  for (const [name, value] of Object.entries(made.attrs ?? {})) element.setAttribute(name, value as string);
  element.insert(0, (made.content ?? []).map(yElement));
  return element;
}
const wideTable = (attrs: Record<string, unknown>): Made => ({ type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', attrs, content: [{ type: 'paragraph', content: ['A cell'] }] }] }] });
const ODD_BLOCKS: Made[] = [
  { type: 'callout', attrs: { emoji: { a: 1 } }, content: [{ type: 'paragraph', content: ['Mind the step'] }] },
  { type: 'heading', attrs: { level: 10_000_000 }, content: ['A title'] },
  { type: 'paragraph', content: [{ type: 'link', link: 7 }] },
  { type: 'paragraph', content: ['Asks ', { type: 'nativeMention', attrs: { kind: 7, id: { a: 1 } } }] },
  { type: 'paragraph', content: ['Asks ', { type: 'nativeMention', attrs: { kind: 'task', id: '' } }] },
  wideTable({ colspan: 10_000_000 }), wideTable({ rowspan: 1_000_000_000 }), wideTable({ colwidth: 'x' }),
  { type: 'orderedList', attrs: { start: 2_000_000_000, type: 'I' }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: ['A point'] }] }] },
  // A row may be shorter than the others: opening the document changes nothing in it.
  { type: 'table', content: [3, 1].map((cells) => ({ type: 'tableRow', content: Array.from({ length: cells }, () => ({ type: 'tableCell', content: [{ type: 'paragraph', content: ['Short'] }] })) })) },
  // Made equally long, its rows would get far more cells than there are.
  { type: 'table', content: [300, ...new Array<number>(300).fill(1)].map((cells) => ({ type: 'tableRow', content: Array.from({ length: cells }, () => ({ type: 'tableCell', content: [{ type: 'paragraph', content: ['Uneven'] }] })) })) },
  // Each cell fits by itself, together they don't.
  { type: 'table', content: Array.from({ length: 200 }, () => wideTable({ colspan: 1000, rowspan: 65_534 }).content![0] as Made).map((row) => ({ ...row, content: [{ ...(row.content![0] as Made), content: [{ type: 'paragraph', content: ['Tall'] }] }] })) },
];

test('a document with values that no editor writes opens for everybody, and can be written in', async () => {
  const browser = await launch();
  try {
    const doc = new Y.Doc();
    doc.getXmlFragment('default').insert(0, ['Before', ...ODD_BLOCKS, 'After'].map((made) => yElement(typeof made === 'string' ? { type: 'paragraph', content: [made] } : made)));
    const before = JSON.stringify(doc.getXmlFragment('default').toString());
    // The stored copy holds the same values, as a server before this one stored them.
    const plain = yDocToJson(doc) as { content: Array<Record<string, any>> };
    plain.content[1]!.attrs.emoji = { a: 1 };
    plain.content[2]!.attrs.level = 10_000_000;
    plain.content[3]!.content[0].marks[0].attrs.href = 7;
    plain.content[6]!.content[0].content[0].attrs.colspan = 10_000_000;
    for (const [who, options] of Object.entries({
      reader: { document: { live: true, content_json: undefined, role: 'view' }, collab: { mode: 'sync', doc, scope: 'readonly' } as Collab },
      'read-only copy': { document: { live: false, content_json: plain } },
      editor: { document: { live: true, content_json: undefined }, collab: { mode: 'sync', doc } as Collab },
    })) {
      const { tab, errors } = await open(browser, 1280, { ...options, ready: 'After' });
      const text = tab.locator('.deft-document-editor');
      for (const words of ['Before', 'Mind the step', 'A title', 'linked words']) assert.equal(await text.getByText(words).count(), 1, `${who}: ${words}`);
      assert.equal(await text.getByText('A cell').count(), 3, who);
      assert.equal(await text.getByText('Unavailable reference').count(), 2, who);
      assert.ok(await text.locator('col').count() <= 8, `${who}: as many columns as there are`);
      // A read-only copy shows the short row filled up, and writes nothing.
      assert.deepEqual([await text.getByText('Uneven').count(), await text.locator('td').count()], [600, who === 'read-only copy' ? 809 : 807], `${who}: as many cells as there are`);
      assert.equal(await text.getByText('Tall').count(), 200, who);
      assert.equal(await text.getByText('A point').count(), 1, who);
      assert.deepEqual(errors, [], who);
      if (who === 'editor') {
        assert.equal(JSON.stringify(doc.getXmlFragment('default').toString()), before, 'opening it wrote nothing');
        await text.getByText('After').click();
        await tab.keyboard.press('End');
        await tab.keyboard.type(' all');
        await text.getByText('Mind the step').click();
        await tab.keyboard.press('End');
        await tab.keyboard.type('!');
        await text.getByText('Uneven').nth(299).click();
        await tab.keyboard.press('End');
        await tab.keyboard.type(' too');
        await eventually(() => JSON.stringify(yDocToJson(doc)).match(/"Uneven(?= too"|")/g)!.length === 600 && JSON.stringify(yDocToJson(doc)).includes('Uneven too'), 'and one in a table');
        await eventually(() => /After all/.test(JSON.stringify(yDocToJson(doc))) && /Mind the step!/.test(JSON.stringify(yDocToJson(doc))), 'both edits reach the server');
        assert.deepEqual(errors, []);
      }
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('such values, and text without a block, may arrive while the document is open', async () => {
  const browser = await launch();
  try {
    for (const role of ['edit', 'view']) {
      const { doc } = serverDoc(['First line', 'Second line']);
      const { tab, errors } = await open(browser, 1280, { document: { live: true, content_json: undefined, role }, collab: { mode: 'sync', doc, scope: role === 'edit' ? 'read-write' : 'readonly' }, ready: 'Second line' });
      const text = tab.locator('.deft-document-editor');
      doc.getXmlFragment('default').insert(1, [yElement('Loose words')]);
      // The server corrects it right after (apps/api/src/collab/server.ts).
      assert.equal(correctStrayContent(doc), 1);
      await text.getByText('Loose words').waitFor();
      doc.getXmlFragment('default').insert(2, ODD_BLOCKS.map(yElement));
      await text.getByText('Mind the step').waitFor();
      // What is no text at all, in the document and in a paragraph.
      for (const place of [doc.getXmlFragment('default'), doc.getXmlFragment('default').get(0) as Y.XmlElement]) place.insert(1, [null, 7, 'x', new Y.Map()] as unknown as Y.XmlText[]);
      assert.ok(correctStrayContent(doc) > 0);
      if (role === 'edit') {
        await text.getByText('Second line').click();
        await tab.keyboard.press('End');
        await tab.keyboard.type(' and more');
        await eventually(() => JSON.stringify(yDocToJson(doc)).includes('Second line and more'), 'typing goes on');
      }
      // Words that are there already get such a link, and somebody comes in after it.
      ((doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).format(0, 5, { link: { href: 7 } });
      const next = await open(browser, 1280, { document: { live: true, content_json: undefined, role }, collab: { mode: 'sync', doc, scope: role === 'edit' ? 'read-write' : 'readonly' }, ready: 'Second line' });
      assert.equal(await next.tab.locator('.deft-document-editor').getByText('First', { exact: true }).count(), 1);
      assert.deepEqual(next.errors, [], role);
      await next.tab.close();
      assert.deepEqual(errors, [], role);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('where the text of a document can’t be shown the page stays, and an earlier version can be brought back', async () => {
  const browser = await launch();
  try {
    const broken = () => { const doc = new Y.Doc(); doc.getXmlFragment('default').insert(0, [yElement({ type: 'paragraph', content: ['Before'] }), yElement('Loose')]); return doc; };
    // Yjs holds each look once, and an editor gets all of them for every piece.
    const heavy = () => {
      const doc = new Y.Doc();
      doc.getXmlFragment('default').insert(0, [yElement({ type: 'paragraph', content: ['x'.repeat(1000)] })]);
      const text = (doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;
      doc.transact(() => {
        for (let at = 0; at < 1000; at += 1) text.format(0, 1000, { [`look${at}`]: {} });
        for (let at = 0; at < 1000; at += 2) text.format(at, 1, { bold: {} });
      });
      return doc;
    };
    for (const { width, role, ready, made } of [
      { width: 1280, role: 'edit', ready: 'bring back an earlier version from History', made: heavy },
      { width: 390, role: 'view', ready: 'ask somebody who can edit it', made: broken },
    ]) {
      const { tab, restores } = await open(browser, width, { document: { live: true, content_json: undefined, role }, collab: { mode: 'sync', doc: made(), scope: role === 'edit' ? 'read-write' : 'readonly' }, ready, touch: width === 390, mobile: width === 390 });
      const said = tab.getByRole('alert').filter({ hasText: 'The text of this document could not be shown.' });
      assert.equal(await said.count(), 1);
      assert.equal(await inside(tab, said), true);
      assert.equal(await tab.getByRole('heading', { name: 'Launch spec' }).or(tab.getByRole('textbox', { name: /title/i })).count() > 0, true, 'the title is there');
      assert.equal(await tab.getByRole('button', { name: 'History' }).count(), role === 'edit' ? 1 : 0);
      if (role === 'edit') {
        await tab.getByRole('button', { name: 'History' }).click();
        const panel = tab.getByRole('complementary', { name: 'Document panel' });
        await panel.getByRole('button', { name: 'Restore Automatic save' }).click();
        await panel.getByRole('button', { name: 'Restore', exact: true }).click();
        await eventually(() => restores.length === 1, 'the version is brought back');
      }
      const again = tab.waitForNavigation();
      await said.getByRole('button', { name: 'Reload' }).click();
      await again;
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

function treeDocRow(over: Record<string, unknown>) {
  return {
    id: 'doc1',
    title: 'Launch spec',
    icon: null,
    folder_id: null,
    parent_document_id: null,
    position: 0,
    updated_at: '2026-12-01T10:00:00.000Z',
    ...over,
  };
}

test('mounted: subpages stays collapsed until opened and is omitted for hidden drives and spreadsheets', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    const visible = await open(browser, 1280, {
      driveTree: () => ({
        status: 200,
        body: { folders: [], documents: [treeDocRow({})] },
      }),
    });
    const toggle = visible.tab.getByRole('button', { name: 'Subpages' });
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await visible.tab.getByRole('button', { name: '+ Add subpage' }).count(), 0);
    assert.equal(
      visible.requests.some((req) => req.path === '/api/drives/d1/tree' || req.path === '/api/drives'),
      false,
      'neither tree nor drives is fetched while collapsed',
    );
    assert.deepEqual(visible.errors, []);
    await visible.tab.close();

    const hidden = await open(browser, 1280, {
      document: {
        drive: { id: 'd-hidden', name: null, kind: null },
        breadcrumb: [{ type: 'document', id: 'doc1', title: 'Launch spec' }],
      },
    });
    assert.equal(await hidden.tab.getByRole('button', { name: 'Subpages' }).count(), 0);
    assert.equal(
      hidden.requests.some((req) => req.path.includes('/tree') || req.path === '/api/drives'),
      false,
    );
    assert.deepEqual(hidden.errors, []);
    await hidden.tab.close();

    const snapshot = createEmptySnapshot();
    const sheet = await open(browser, 1280, {
      document: {
        kind: 'spreadsheet',
        live: false,
        content_json: undefined,
        sheet: {
          snapshot,
          computed: evaluateSheet(snapshot),
          row_count: 1,
          col_count: 1,
          populated_cell_count: 0,
        },
      },
      ready: null,
    });
    await sheet.tab.getByRole('gridcell').first().waitFor();
    assert.equal(await sheet.tab.getByRole('button', { name: 'Subpages' }).count(), 0);
    assert.deepEqual(sheet.errors, []);
    await sheet.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: expanding subpages lists direct children in tree order as 44px links and shows empty text when none exist', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    const populated = await open(browser, 1280, {
      driveTree: () => ({
        status: 200,
        body: {
          folders: [{ id: 'f1', parent_folder_id: null, name: 'Specs', position: 0 }],
          documents: [
            treeDocRow({ id: 'doc1', folder_id: 'f1', title: 'Launch spec', position: 0 }),
            treeDocRow({ id: 'sib1', folder_id: 'f1', title: 'Sibling page', position: 1 }),
            treeDocRow({ id: 'sub-b', parent_document_id: 'doc1', title: 'Costs', position: 2 }),
            treeDocRow({ id: 'sub-a', parent_document_id: 'doc1', title: 'Architecture', position: 1 }),
            treeDocRow({ id: 'sub-empty', parent_document_id: 'doc1', title: '   ', position: 3 }),
            treeDocRow({ id: 'grand-1', parent_document_id: 'sub-a', title: 'Grandchild note', position: 0 }),
          ],
        },
      }),
    });
    const toggle = populated.tab.getByRole('button', { name: 'Subpages' });
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    const section = populated.tab.getByRole('region', { name: 'Subpages' });
    await section.getByRole('link', { name: 'Architecture' }).waitFor();
    const links = section.getByRole('link');
    assert.equal(await links.count(), 3);
    const titles = await links.evaluateAll((els: Element[]) => els.map((el) => el.textContent?.trim()));
    assert.deepEqual(titles, ['Architecture', 'Costs', 'Untitled']);
    const hrefs = await links.evaluateAll((els: Element[]) => els.map((el) => el.getAttribute('href')));
    assert.deepEqual(hrefs, ['/d/sub-a', '/d/sub-b', '/d/sub-empty']);
    for (const link of await links.all()) {
      const box = await link.boundingBox();
      assert.ok(box !== null && box.height >= 43.5, `subpage link is at least 44px tall (got ${box?.height})`);
    }
    assert.equal(await section.getByText('Sibling page').count(), 0);
    assert.equal(await section.getByText('Grandchild note').count(), 0);
    assert.deepEqual(populated.errors, []);
    await populated.tab.close();

    const empty = await open(browser, 1280, {
      driveTree: () => ({
        status: 200,
        body: { folders: [], documents: [treeDocRow({})] },
      }),
    });
    await empty.tab.getByRole('button', { name: 'Subpages' }).click();
    const emptySection = empty.tab.getByRole('region', { name: 'Subpages' });
    await emptySection.getByText('No subpages yet.').waitFor();
    assert.equal(await emptySection.getByRole('link').count(), 0);
    assert.deepEqual(empty.errors, []);
    await empty.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: "+ Add subpage" appears only for editable pages on unfrozen editable drives and wraps cleanly at 390px', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    const editablePhone = await open(browser, 390, {
      touch: true,
      mobile: true,
      driveTree: () => ({
        status: 200,
        body: {
          folders: [],
          documents: [
            treeDocRow({}),
            treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Costs', position: 0 }),
          ],
        },
      }),
    });
    const phoneSection = editablePhone.tab.getByRole('region', { name: 'Subpages' });
    const phoneToggle = phoneSection.getByRole('button', { name: 'Subpages' });
    await phoneToggle.click();
    const addButton = phoneSection.getByRole('button', { name: '+ Add subpage' });
    await addButton.waitFor();
    assert.equal(await addButton.isDisabled(), false);
    assert.equal(await inside(editablePhone.tab, phoneToggle), true);
    assert.equal(await inside(editablePhone.tab, addButton), true);
    assert.ok((await tapSize(addButton)).height >= 44, 'touch target is at least 44px');
    const overflow = await editablePhone.tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `no horizontal overflow at 390px (overflow ${overflow}px)`);
    assert.deepEqual(editablePhone.errors, []);
    await editablePhone.tab.close();

    const viewer = await open(browser, 1280, {
      document: { role: 'view' },
      driveTree: () => ({
        status: 200,
        body: {
          folders: [],
          documents: [
            treeDocRow({}),
            treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Costs', position: 0 }),
          ],
        },
      }),
    });
    const viewerSection = viewer.tab.getByRole('region', { name: 'Subpages' });
    await viewerSection.getByRole('button', { name: 'Subpages' }).click();
    await viewerSection.getByRole('link', { name: 'Costs' }).waitFor();
    assert.equal(await viewerSection.getByRole('button', { name: '+ Add subpage' }).count(), 0);
    assert.equal(
      viewer.requests.some((req) => req.path === '/api/drives'),
      false,
      'read-only viewer never requests /api/drives',
    );
    assert.deepEqual(viewer.errors, []);
    await viewer.tab.close();

    for (const driveOverrides of [
      { role: 'edit', frozen: true },
      { role: 'view', frozen: false },
    ]) {
      let releaseTree!: () => void;
      const treeGate = new Promise<void>((resolve) => {
        releaseTree = resolve;
      });
      const restricted = await open(browser, 1280, {
        drivesReply: () => ({
          status: 200,
          body: { notes_move_pending: false, drives: [driveRow(driveOverrides)] },
        }),
        driveTree: async () => {
          await treeGate;
          return {
            status: 200,
            body: { folders: [], documents: [treeDocRow({})] },
          };
        },
      });
      const section = restricted.tab.getByRole('region', { name: 'Subpages' });
      const drivesResponse = restricted.tab.waitForResponse(
        (response: { url: () => string; status: () => number }) =>
          new URL(response.url()).pathname === '/api/drives' && response.status() === 200,
      );
      await section.getByRole('button', { name: 'Subpages' }).click();
      const fulfilledDrives = await drivesResponse;
      await fulfilledDrives.finished();
      await restricted.tab.evaluate(
        () => new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve();
            });
          });
        }),
      );
      releaseTree();
      await section.getByText('No subpages yet.').waitFor();
      assert.equal(
        restricted.requests.some((req) => req.path === '/api/drives'),
        true,
        'editable page checks /api/drives before deciding editability',
      );
      assert.equal(await section.getByRole('button', { name: '+ Add subpage' }).count(), 0);
      assert.deepEqual(restricted.errors, []);
      await restricted.tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('mounted: "+ Add subpage" prevents double-tap, refreshes both tree keys, navigates cleanly and validates document.id', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    const { doc } = serverDoc('Ship the checkout redesign.');
    const bodyBefore = JSON.stringify(yDocToJson(doc));
    const createdPayloads: unknown[] = [];
    let createdInTree = false;
    let markCreateStarted!: () => void;
    const createStarted = new Promise<void>((resolve) => {
      markCreateStarted = resolve;
    });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });

    const opened = await open(browser, 1280, {
      document: { live: true, content_json: undefined },
      collab: { mode: 'sync', doc },
      sideMenu: true,
      drives: [
        driveRow({ id: 'd-mine', name: 'My drive', kind: 'personal', is_mine: true, is_member: true }),
        driveRow({ is_member: true }),
      ],
      driveTree: () => ({
        status: 200,
        body: {
          folders: [],
          documents: createdInTree
            ? [
                treeDocRow({}),
                treeDocRow({ id: 'sub/new 1', parent_document_id: 'doc1', title: 'Fresh subpage', position: 0 }),
              ]
            : [treeDocRow({})],
        },
      }),
      createDocument: async (body) => {
        createdPayloads.push(body);
        markCreateStarted();
        await createGate;
        createdInTree = true;
        return {
          status: 201,
          body: { document: { id: 'sub/new 1' } },
        };
      },
    });

    await opened.tab.addStyleTag({ content: '#root { display: flex; height: 100vh }' });
    const sidebar = opened.tab.locator('aside');
    await sidebar.getByRole('button', { name: 'Expand Engineering' }).click();
    await sidebar.getByRole('link', { name: 'Launch spec' }).waitFor();

    const section = opened.tab.getByRole('region', { name: 'Subpages' });
    await section.getByRole('button', { name: 'Subpages' }).click();
    const addButton = section.getByRole('button', { name: '+ Add subpage' });
    await addButton.waitFor();

    const treeFetchesBefore = opened.requests.filter(
      (req) => req.method === 'GET' && req.path === '/api/drives/d1/tree',
    ).length;

    await addButton.evaluate((el: HTMLButtonElement) => {
      el.click();
      el.click();
    });
    await createStarted;
    const addingButton = section.getByRole('button', { name: 'Adding…' });
    await addingButton.waitFor();
    assert.equal(await addingButton.isDisabled(), true);
    assert.equal(await addingButton.getAttribute('aria-busy'), 'true');
    releaseCreate();

    await eventually(
      () => opened.tab.evaluate(() => window.location.pathname === '/d/sub%2Fnew%201'),
      'navigates to encoded created subpage id',
    );
    await eventually(
      () => opened.requests.filter((req) => req.method === 'GET' && req.path === '/api/drives/d1/tree').length >= treeFetchesBefore + 2,
      'refreshes both scoped and sidebar drive tree keys',
    );
    await sidebar.getByRole('link', { name: 'Fresh subpage' }).waitFor();
    await section.getByRole('link', { name: 'Fresh subpage' }).waitFor();

    assert.deepEqual(createdPayloads, [{ drive_id: 'd1', parent_document_id: 'doc1' }]);
    assert.equal(JSON.stringify(yDocToJson(doc)), bodyBefore, 'parent document body is untouched');
    assert.deepEqual(opened.errors, []);
    await opened.tab.close();

    const invalid = await open(browser, 1280, {
      driveTree: () => ({
        status: 200,
        body: { folders: [], documents: [treeDocRow({})] },
      }),
      createDocument: () => ({
        status: 201,
        body: { document: { id: '   ' } },
      }),
    });
    const invalidSection = invalid.tab.getByRole('region', { name: 'Subpages' });
    await invalidSection.getByRole('button', { name: 'Subpages' }).click();
    await invalidSection.getByRole('button', { name: '+ Add subpage' }).click();
    await invalidSection.getByRole('alert').filter({ hasText: 'Could not open the new subpage.' }).waitFor();
    assert.equal(await invalid.tab.evaluate(() => window.location.pathname), '/d/doc1');
    assert.deepEqual(invalid.errors, []);
    await invalid.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: subpages handles tree 403/404, transient retry, workspace pause and POST 403/503 PAUSED refusals', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    // (a) Initial 404 access refusal: inline refusal, no links, no "+ Add subpage", no "Try again".
    const missing = await open(browser, 1280, {
      driveTree: () => ({
        status: 404,
        body: { error: 'Drive not found', code: 'NOT_FOUND' },
      }),
    });
    const missingSection = missing.tab.getByRole('region', { name: 'Subpages' });
    await missingSection.getByRole('button', { name: 'Subpages' }).click();
    await missingSection.getByRole('alert').filter({ hasText: "You don't have access to view subpages." }).waitFor();
    assert.equal(await missingSection.getByRole('link').count(), 0);
    assert.equal(await missingSection.getByRole('button', { name: '+ Add subpage' }).count(), 0);
    assert.equal(await missingSection.getByRole('button', { name: 'Try again' }).count(), 0);
    assert.deepEqual(missing.errors, []);
    await missing.tab.close();

    // (b) Transient 500 followed by "Try again" reload.
    let treeAttempts = 0;
    const transient = await open(browser, 1280, {
      driveTree: () => {
        treeAttempts += 1;
        if (treeAttempts === 1) {
          return { status: 500, body: { error: 'Temporary failure' } };
        }
        return {
          status: 200,
          body: {
            folders: [],
            documents: [
              treeDocRow({}),
              treeDocRow({ id: 'sub-ok', parent_document_id: 'doc1', title: 'Recovered child', position: 0 }),
            ],
          },
        };
      },
    });
    const transientSection = transient.tab.getByRole('region', { name: 'Subpages' });
    await transientSection.getByRole('button', { name: 'Subpages' }).click();
    await transientSection.getByText("Couldn't load subpages.").waitFor();
    assert.equal(await transientSection.getByRole('button', { name: '+ Add subpage' }).count(), 0);
    await transientSection.getByRole('button', { name: 'Try again' }).click();
    await transientSection.getByRole('link', { name: 'Recovered child' }).waitFor();
    await transientSection.getByRole('button', { name: '+ Add subpage' }).waitFor();
    assert.equal(treeAttempts, 2);
    assert.deepEqual(transient.errors, []);
    await transient.tab.close();

    // (c) Paused workspace disables "+ Add subpage" and prevents writes.
    const pausedPage = await open(browser, 1280, {
      paused: { reason: 'restore_review' },
      driveTree: () => ({
        status: 200,
        body: { folders: [], documents: [treeDocRow({})] },
      }),
      createDocument: () => ({
        status: 201,
        body: { document: { id: 'should-not-create' } },
      }),
    });
    const pausedSection = pausedPage.tab.getByRole('region', { name: 'Subpages' });
    await pausedSection.getByRole('button', { name: 'Subpages' }).click();
    const pausedAdd = pausedSection.getByRole('button', { name: '+ Add subpage' });
    await pausedAdd.waitFor();
    assert.equal(await pausedAdd.isDisabled(), true);
    await pausedAdd.click({ force: true });
    assert.equal(
      pausedPage.requests.filter((req) => req.method === 'POST' && req.path === '/api/documents').length,
      0,
    );
    assert.equal(await pausedPage.tab.evaluate(() => window.location.pathname), '/d/doc1');
    assert.deepEqual(pausedPage.errors, []);
    await pausedPage.tab.close();

    // (d) POST 403 refusal renders inline without navigating, and tree revalidation 403 hides cached children + "+ Add subpage".
    let treeRevoked = false;
    const forbidden = await open(browser, 1280, {
      driveTree: () => {
        if (treeRevoked) {
          return { status: 403, body: { error: 'Forbidden', code: 'FORBIDDEN' } };
        }
        return {
          status: 200,
          body: {
            folders: [],
            documents: [
              treeDocRow({}),
              treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Costs', position: 0 }),
            ],
          },
        };
      },
      createDocument: () => {
        treeRevoked = true;
        return {
          status: 403,
          body: { error: 'You cannot add subpages here.', code: 'FORBIDDEN' },
        };
      },
    });
    const forbiddenSection = forbidden.tab.getByRole('region', { name: 'Subpages' });
    await forbiddenSection.getByRole('button', { name: 'Subpages' }).click();
    await forbiddenSection.getByRole('link', { name: 'Costs' }).waitFor();
    await forbiddenSection.getByRole('button', { name: '+ Add subpage' }).click();
    await forbiddenSection.getByRole('alert').filter({ hasText: 'You cannot add subpages here.' }).waitFor();
    await forbiddenSection.getByRole('alert').filter({ hasText: "You don't have access to view subpages." }).waitFor();
    assert.equal(await forbiddenSection.getByRole('link', { name: 'Costs' }).count(), 0);
    assert.equal(await forbiddenSection.getByRole('button', { name: '+ Add subpage' }).count(), 0);
    assert.equal(await forbidden.tab.evaluate(() => window.location.pathname), '/d/doc1');
    assert.deepEqual(forbidden.errors, []);
    await forbidden.tab.close();

    // (e) POST 503 PAUSED refusal renders calmed paused message inline without navigating.
    const pausedRefusal = await open(browser, 1280, {
      driveTree: () => ({
        status: 200,
        body: { folders: [], documents: [treeDocRow({})] },
      }),
      createDocument: () => ({
        status: 503,
        body: { error: 'Operator maintenance pause', code: 'PAUSED' },
      }),
    });
    const pausedRefusalSection = pausedRefusal.tab.getByRole('region', { name: 'Subpages' });
    await pausedRefusalSection.getByRole('button', { name: 'Subpages' }).click();
    await pausedRefusalSection.getByRole('button', { name: '+ Add subpage' }).click();
    await pausedRefusalSection.getByRole('alert').filter({
      hasText: 'Nothing was changed: this workspace is paused. See the notice at the top of the page.',
    }).waitFor();
    assert.equal(await pausedRefusal.tab.evaluate(() => window.location.pathname), '/d/doc1');
    assert.deepEqual(pausedRefusal.errors, []);
    await pausedRefusal.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: subpages live-refreshes on document:updated for its drive, ignores other drives and closed state, and coalesces bursts', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    let subpages = [treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Costs', position: 0 })];
    let treeReads = 0;
    const opened = await open(browser, 1280, {
      driveTree: () => {
        treeReads += 1;
        return {
          status: 200,
          body: { folders: [], documents: [treeDocRow({}), ...subpages] },
        };
      },
    });
    const emitUpdated = (payload: Record<string, unknown>) => opened.tab.evaluate((p: Record<string, unknown>) => {
      const token = localStorage.getItem('deft-access-token') || '';
      const socket = (window as any).__deftGetSocket(token);
      for (const listener of socket.listeners('document:updated').slice()) listener(p);
    }, payload);
    const updatedListenerCount = () => opened.tab.evaluate(() => {
      const token = localStorage.getItem('deft-access-token') || '';
      return (window as any).__deftGetSocket(token).listeners('document:updated').length as number;
    });

    const section = opened.tab.getByRole('region', { name: 'Subpages' });
    const toggle = section.getByRole('button', { name: 'Subpages' });

    // Closed: no extra listener and no reads on document:updated.
    const closedListeners = await updatedListenerCount();
    await emitUpdated({ id: 'sub-2', drive_id: 'd1' });
    await opened.tab.waitForTimeout(1_300);
    assert.equal(treeReads, 0, 'closed subpages reads nothing on document:updated');

    // Open: subscribes and loads once.
    await toggle.click();
    await section.getByRole('link', { name: 'Costs' }).waitFor();
    assert.equal(treeReads, 1);
    assert.equal(await updatedListenerCount(), closedListeners + 1, 'open subpages attaches one socket listener');

    // Event for another drive does not re-read.
    await emitUpdated({ id: 'sub-other', drive_id: 'd-other' });
    await opened.tab.waitForTimeout(1_300);
    assert.equal(treeReads, 1, 'other drive event does not trigger a tree read');

    // Event for this drive re-reads and shows the new subpage.
    subpages = [
      treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Costs (v2)', position: 0 }),
      treeDocRow({ id: 'sub-2', parent_document_id: 'doc1', title: 'Timeline', position: 1 }),
    ];
    await emitUpdated({ id: 'sub-2', drive_id: 'd1' });
    await section.getByRole('link', { name: 'Timeline' }).waitFor();
    await section.getByRole('link', { name: 'Costs (v2)' }).waitFor();
    const afterSingleEvent = treeReads;
    assert.equal(afterSingleEvent, 2);

    // Burst of 10 events in one moment produces only 1 or 2 reads.
    subpages = [
      ...subpages,
      treeDocRow({ id: 'sub-3', parent_document_id: 'doc1', title: 'Risks', position: 2 }),
    ];
    await opened.tab.evaluate(() => {
      const token = localStorage.getItem('deft-access-token') || '';
      const socket = (window as any).__deftGetSocket(token);
      const listeners = socket.listeners('document:updated').slice();
      for (let i = 0; i < 10; i += 1) {
        for (const listener of listeners) listener({ id: `burst-${i}`, drive_id: 'd1' });
      }
    });
    await section.getByRole('link', { name: 'Risks' }).waitFor();
    await opened.tab.waitForTimeout(1_300);
    const burstReads = treeReads - afterSingleEvent;
    assert.ok(burstReads >= 1 && burstReads <= 2, `10 burst events cause 1-2 tree reads (got ${burstReads})`);

    // Closing removes the listener and stops further reads.
    // A change just before the list is closed and opened again is read.
    subpages = [treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Costs (v3)', position: 0 })];
    await emitUpdated({ id: 'sub-1', drive_id: 'd1' });
    await toggle.click();
    await toggle.click();
    await section.getByRole('link', { name: 'Costs (v3)' }).waitFor({ timeout: 5_000 });

    await toggle.click();
    assert.equal(await updatedListenerCount(), closedListeners, 'closing subpages removes its socket listener');
    const readsAtClose = treeReads;
    await emitUpdated({ id: 'sub-4', drive_id: 'd1' });
    await opened.tab.waitForTimeout(1_300);
    assert.equal(treeReads, readsAtClose, 'closed subpages stops reading on document:updated');

    assert.deepEqual(opened.errors, []);
    await opened.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: subpages shows access note linked via aria-describedby only with + Add subpage at 1280px and 390px (light and dark)', { timeout: 30_000 }, async () => {
  const browser = await launch();
  const shotDir = process.env.DEFT_SUBPAGES_SHOTS;
  if (shotDir) mkdirSync(shotDir, { recursive: true });
  try {
    // 1. Editable page on unfrozen editable drive: note appears when expanded, linked by aria-describedby, fits 1280 & 390 light/dark.
    for (const theme of ['light', 'dark'] as const) {
      for (const width of [1280, 390] as const) {
        const opened = await open(browser, width, {
          theme,
          touch: width === 390,
          mobile: width === 390,
          driveTree: () => ({
            status: 200,
            body: {
              folders: [],
              documents: [
                treeDocRow({}),
                treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Costs', position: 0 }),
                treeDocRow({ id: 'sub-2', parent_document_id: 'doc1', title: 'Timeline', position: 1 }),
              ],
            },
          }),
        });
        const section = opened.tab.getByRole('region', { name: 'Subpages' });
        const toggle = section.getByRole('button', { name: 'Subpages' });
        // Collapsed: no button and no note.
        assert.equal(await section.getByText("Starts with this page's access").count(), 0);

        await toggle.click();
        const addButton = section.getByRole('button', { name: '+ Add subpage' });
        await addButton.waitFor();
        const describedBy = await addButton.getAttribute('aria-describedby');
        assert.ok(describedBy, `${width}/${theme}: + Add subpage has aria-describedby`);
        const note = opened.tab.locator(`[id="${describedBy}"]`);
        assert.equal(await note.textContent(), "Starts with this page's access");
        assert.equal(await inside(opened.tab, note), true, `${width}/${theme}: note fits inside viewport`);
        assert.equal(await inside(opened.tab, addButton), true, `${width}/${theme}: button fits inside viewport`);
        const overflow = await opened.tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(overflow <= 0, `${width}/${theme}: no horizontal overflow (${overflow}px)`);

        if (shotDir) {
          await section.scrollIntoViewIfNeeded();
          await section.screenshot({ path: path.join(shotDir, `${width}-${theme}.png`) });
        }
        assert.deepEqual(opened.errors, []);
        await opened.tab.close();
      }
    }

    // 2. Read-only viewer: no "+ Add subpage", so no access note.
    const viewer = await open(browser, 1280, {
      document: { role: 'view' },
      driveTree: () => ({
        status: 200,
        body: {
          folders: [],
          documents: [
            treeDocRow({}),
            treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Costs', position: 0 }),
          ],
        },
      }),
    });
    const viewerSection = viewer.tab.getByRole('region', { name: 'Subpages' });
    await viewerSection.getByRole('button', { name: 'Subpages' }).click();
    await viewerSection.getByRole('link', { name: 'Costs' }).waitFor();
    assert.equal(await viewerSection.getByRole('button', { name: '+ Add subpage' }).count(), 0);
    assert.equal(await viewerSection.getByText("Starts with this page's access").count(), 0);
    assert.deepEqual(viewer.errors, []);
    await viewer.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: POST 404 whose refreshed tree omits the parent hides "+ Add subpage" and blocks writes during recovery', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    let parentDeleted = false;
    let postCount = 0;
    let markRefreshStarted!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve;
    });
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const missingParent = await open(browser, 1280, {
      driveTree: async () => {
        if (!parentDeleted) {
          return {
            status: 200,
            body: {
              folders: [],
              documents: [
                treeDocRow({}),
                treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Costs', position: 0 }),
              ],
            },
          };
        }
        markRefreshStarted();
        await refreshGate;
        return {
          status: 200,
          body: {
            folders: [],
            documents: [
              treeDocRow({ id: 'other-doc', title: 'Other page', position: 0 }),
            ],
          },
        };
      },
      createDocument: () => {
        postCount += 1;
        parentDeleted = true;
        return {
          status: 404,
          body: { error: 'Parent document not found.', code: 'NOT_FOUND' },
        };
      },
    });

    const section = missingParent.tab.getByRole('region', { name: 'Subpages' });
    await section.getByRole('button', { name: 'Subpages' }).click();
    await section.getByRole('link', { name: 'Costs' }).waitFor();
    await section.getByRole('button', { name: '+ Add subpage' }).click();

    await section.getByRole('alert').filter({ hasText: 'Parent document not found.' }).waitFor();
    await refreshStarted;

    const recoveringButton = section.getByRole('button', { name: 'Adding…' });
    await recoveringButton.waitFor();
    assert.equal(await recoveringButton.isDisabled(), true);
    assert.equal(await recoveringButton.getAttribute('aria-busy'), 'true');
    await recoveringButton.click({ force: true });
    assert.equal(postCount, 1, 'second write is prevented while refusal revalidation is pending');

    releaseRefresh();

    await section.getByText('No subpages yet.').waitFor();
    assert.equal(await section.getByRole('link').count(), 0);
    assert.equal(await section.getByRole('button', { name: '+ Add subpage' }).count(), 0);
    assert.equal(await section.getByRole('button', { name: 'Adding…' }).count(), 0);
    assert.equal(postCount, 1);
    assert.equal(await missingParent.tab.evaluate(() => window.location.pathname), '/d/doc1');
    assert.deepEqual(missingParent.errors, []);
    await missingParent.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: collapsing subpages during an in-flight POST 404 still revalidates tree and drives before reopening', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    let parentDeleted = false;
    let postCount = 0;
    let treeFetches = 0;
    let drivesFetches = 0;
    let markPostStarted!: () => void;
    const postStarted = new Promise<void>((resolve) => {
      markPostStarted = resolve;
    });
    let releasePost!: () => void;
    const postGate = new Promise<void>((resolve) => {
      releasePost = resolve;
    });

    const collapsedRecovery = await open(browser, 1280, {
      drivesReply: () => {
        drivesFetches += 1;
        return {
          status: 200,
          body: { notes_move_pending: false, drives: [driveRow({})] },
        };
      },
      driveTree: () => {
        treeFetches += 1;
        if (!parentDeleted) {
          return {
            status: 200,
            body: {
              folders: [],
              documents: [
                treeDocRow({}),
                treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Costs', position: 0 }),
              ],
            },
          };
        }
        return {
          status: 200,
          body: {
            folders: [],
            documents: [
              treeDocRow({ id: 'other-doc', title: 'Other page', position: 0 }),
            ],
          },
        };
      },
      createDocument: async () => {
        postCount += 1;
        markPostStarted();
        await postGate;
        parentDeleted = true;
        return {
          status: 404,
          body: { error: 'Parent document not found.', code: 'NOT_FOUND' },
        };
      },
    });

    const section = collapsedRecovery.tab.getByRole('region', { name: 'Subpages' });
    const toggle = section.getByRole('button', { name: 'Subpages' });
    await toggle.click();
    await section.getByRole('link', { name: 'Costs' }).waitFor();
    const addButton = section.getByRole('button', { name: '+ Add subpage' });
    await addButton.waitFor();

    await addButton.click();
    await postStarted;
    await section.getByRole('button', { name: 'Adding…' }).waitFor();

    const treeBefore = treeFetches;
    const drivesBefore = drivesFetches;

    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await section.getByRole('button', { name: 'Adding…' }).count(), 0);
    assert.equal(await section.getByRole('button', { name: '+ Add subpage' }).count(), 0);

    const refreshedTreeResponse = collapsedRecovery.tab.waitForResponse(
      (response: { url: () => string; status: () => number }) =>
        new URL(response.url()).pathname === '/api/drives/d1/tree' && response.status() === 200,
    );
    const refreshedDrivesResponse = collapsedRecovery.tab.waitForResponse(
      (response: { url: () => string; status: () => number }) =>
        new URL(response.url()).pathname === '/api/drives' && response.status() === 200,
    );

    releasePost();

    const treeRes = await refreshedTreeResponse;
    const drivesRes = await refreshedDrivesResponse;
    await treeRes.finished();
    await drivesRes.finished();
    assert.ok(treeFetches > treeBefore, 'tree revalidates while collapsed');
    assert.ok(drivesFetches > drivesBefore, 'drives revalidates while collapsed');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');

    await collapsedRecovery.tab.evaluate(
      () => new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      }),
    );

    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await section.getByText('No subpages yet.').waitFor();
    await section.getByRole('alert').filter({ hasText: 'Parent document not found.' }).waitFor();
    assert.equal(await section.getByRole('link').count(), 0);
    assert.equal(await section.getByRole('button', { name: '+ Add subpage' }).count(), 0);
    assert.equal(await section.getByRole('button', { name: 'Adding…' }).count(), 0);
    assert.equal(postCount, 1);
    assert.equal(await collapsedRecovery.tab.evaluate(() => window.location.pathname), '/d/doc1');
    assert.deepEqual(collapsedRecovery.errors, []);
    await collapsedRecovery.tab.close();
  } finally {
    await browser.close();
  }
});

const PRESENT_THREE_SLIDES = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { id: 'p-h1', level: 1 }, content: [{ type: 'text', text: 'What shipped' }] },
    {
      type: 'bulletList', attrs: { id: 'p-ul' }, content: [
        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Instant receipts' }] }] },
        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Faster search' }] }] },
      ],
    },
    { type: 'heading', attrs: { id: 'p-h2', level: 2 }, content: [{ type: 'text', text: 'Rollout' }] },
    { type: 'paragraph', attrs: { id: 'p-p1' }, content: [{ type: 'text', text: 'Friday, 10 am' }] },
    {
      type: 'taskView',
      attrs: { id: 'p-tv', config: { v: 1, project_id: 'proj-secret-42', filters: { assignee: 'user-secret-7' }, sort: { by: 'priority', dir: 'asc' }, columns: ['status'], limit: 20 } },
    },
    { type: 'horizontalRule', attrs: { id: 'p-hr' } },
    {
      type: 'table', attrs: { id: 'p-tbl' }, content: [
        {
          type: 'tableRow', content: [
            { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Area' }] }] },
            { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ready' }] }] },
          ],
        },
      ],
    },
  ],
};

const ABORTED_MOUNT_GETS = new Set([
  '/api/documents/doc1/mentioned-in',
  '/api/documents/doc1/knowledge',
  '/api/documents/doc1/suggestions',
  '/api/documents/doc1/comments',
  '/api/documents/doc1/authors',
  '/api/native-mentions/capabilities',
]);

async function ensureNameGuard(tab: any) {
  await tab.addScriptTag({ content: 'window.__name = (value) => value;' });
}

async function installIntervalTracker(tab: any) {
  await ensureNameGuard(tab);
  await tab.evaluate(() => {
    const realSet = window.setInterval.bind(window);
    const realClear = window.clearInterval.bind(window);
    const active = new Set<number>();
    (window as any).__presentTimers = active;
    window.setInterval = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
      const id = realSet(fn, ms, ...rest);
      if (ms === 1_000) active.add(id);
      return id;
    }) as typeof window.setInterval;
    window.clearInterval = ((id?: number) => {
      if (typeof id === 'number') active.delete(id);
      realClear(id);
    }) as typeof window.clearInterval;
  });
}

const activePresentTimers = (tab: any): Promise<number> =>
  tab.evaluate(() => ((window as any).__presentTimers as Set<number> | undefined)?.size ?? 0);

async function pauseFakeClock(tab: any) {
  for (let lead = 250; ; lead *= 2) {
    const now = await tab.evaluate(() => Date.now());
    try {
      await tab.clock.pauseAt(now + lead);
      break;
    } catch (error) {
      if (!/past/i.test(String(error)) || lead >= 32_000) throw error;
    }
  }
}

test('mounted: Present opens live text on desktop and phone with exports off, handles fullscreen denial, latest keystroke, keyboard limits, single Space, Escape, owned fullscreen exit, and focus return', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    // Desktop (1280x800): live editor, exports off, fullscreen denied.
    const doc = jsonToYDoc(PRESENT_THREE_SLIDES as never);
    const { tab, errors, requests } = await open(browser, 1280, {
      document: { live: true, title: 'Launch review', content_json: undefined },
      collab: { mode: 'sync', doc },
      capabilities: { import_export_enabled: false },
      taskRows: [],
      ready: 'Friday, 10 am',
    });
    await tab.getByText('No tasks to show.').waitFor({ timeout: 5_000 });
    await installIntervalTracker(tab);
    await tab.evaluate(() => {
      (window as any).__fsTargetTag = null;
      (window as any).__fsInsideDialog = false;
      HTMLElement.prototype.requestFullscreen = function () {
        (window as any).__fsTargetTag = this.tagName;
        (window as any).__fsInsideDialog = this.tagName !== 'DIALOG' && Boolean(this.closest('dialog'));
        return Promise.reject(new DOMException('Denied', 'NotAllowedError'));
      };
    });

    // Type latest keystroke and immediately open Present (must not rely on delayed History snapshot).
    await tab.locator('.ProseMirror').getByText('Friday, 10 am').click();
    await tab.keyboard.press('End');
    await tab.keyboard.type(' sharp');
    await tab.getByRole('button', { name: 'More actions' }).click();
    const menuItems = await tab.getByRole('menuitem').allTextContents();
    assert.deepEqual(menuItems.slice(0, 2), ['Copy link', 'Present'], 'Present sits second after Copy link');
    assert.equal(menuItems.some((label: string) => /Export|Print/.test(label)), false, 'exports are off');

    const reqCountBefore = requests.length;
    await tab.getByRole('menuitem', { name: 'Present' }).click();
    const dialog = tab.getByRole('dialog', { name: 'Presentation' });
    await dialog.waitFor({ timeout: 5_000 });
    assert.equal(await tab.evaluate(() => (window as any).__fsInsideDialog), true, 'fullscreen requested on inner shell');
    assert.equal(await activePresentTimers(tab), 1, 'elapsed timer started');

    // Geometry, colours, and typography at 1280x800.
    const stage = dialog.getByRole('region', { name: 'Slide 1 of 3' });
    await stage.waitFor({ timeout: 5_000 });
    const stageBox = (await stage.boundingBox())!;
    assert.ok(Math.abs(stageBox.width - 1200) <= 1.5 && Math.abs(stageBox.height - 675) <= 1.5, `desktop 16:9 stage: ${JSON.stringify(stageBox)}`);
    const looks = await tab.evaluate(() => {
      const rgbOf = (css: string) => {
        const srgb = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(css);
        if (srgb) return [srgb[1], srgb[2], srgb[3]].map((v) => Math.round(Number(v) * 255));
        const rgb = /^rgba?\(\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(css);
        return rgb ? [rgb[1], rgb[2], rgb[3]].map((v) => Math.round(Number(v))) : [];
      };
      const dlg = document.querySelector('dialog')!;
      const sec = dlg.querySelector('section')!;
      const inset = sec.firstElementChild as HTMLElement;
      const h1 = sec.querySelector('h1')!;
      const li = sec.querySelector('li')!;
      const exitBtn = [...dlg.querySelectorAll('button')].at(-1)!;
      const dark = {
        backdrop: rgbOf(getComputedStyle(dlg).backgroundColor),
        stage: rgbOf(getComputedStyle(sec).backgroundColor),
        inset: getComputedStyle(inset).paddingTop,
        h1Size: getComputedStyle(h1).fontSize,
        h1Font: getComputedStyle(h1).fontFamily,
        bodySize: getComputedStyle(li).fontSize,
        bodyFont: getComputedStyle(li).fontFamily,
        ctrlInk: rgbOf(getComputedStyle(exitBtn).color),
      };
      document.documentElement.classList.remove('dark');
      document.documentElement.classList.add('light');
      const light = {
        backdrop: rgbOf(getComputedStyle(dlg).backgroundColor),
        shell: rgbOf(getComputedStyle(dlg.firstElementChild as HTMLElement).backgroundColor),
        stage: rgbOf(getComputedStyle(sec).backgroundColor),
        stageInk: rgbOf(getComputedStyle(sec).color),
        ctrlInk: rgbOf(getComputedStyle(exitBtn).color),
      };
      document.documentElement.classList.remove('light');
      document.documentElement.classList.add('dark');
      return { dark, light };
    });
    assert.deepEqual(looks.dark.backdrop, [15, 14, 13]);
    assert.deepEqual(looks.dark.stage, [251, 250, 247]);
    assert.equal(looks.dark.inset, '72px', '6% of 1200px stage width');
    assert.equal(looks.dark.h1Size, '48px');
    assert.match(looks.dark.h1Font, /Literata/i);
    assert.equal(looks.dark.bodySize, '28px');
    assert.match(looks.dark.bodyFont, /Instrument Sans/i);
    assert.deepEqual(looks.light.backdrop, [15, 14, 13], 'light theme keeps #0F0E0D backdrop');
    assert.deepEqual(looks.light.shell, [15, 14, 13], 'light theme keeps #0F0E0D shell');
    assert.deepEqual(looks.light.stage, [251, 250, 247], 'light theme keeps #FBFAF7 stage');
    assert.deepEqual(looks.light.stageInk, [36, 34, 31], 'light theme keeps #24221F stage ink');
    assert.deepEqual(looks.light.ctrlInk, looks.dark.ctrlInk, 'light theme keeps control ink parity');

    const prev = dialog.getByRole('button', { name: 'Previous slide' });
    const next = dialog.getByRole('button', { name: 'Next slide' });
    assert.equal(await prev.isDisabled(), true, 'clamped at start');
    assert.equal(await next.isDisabled(), false);
    assert.equal((await dialog.getByRole('status').textContent())?.trim(), 'Slide 1 of 3: What shipped');

    // Boundary clamp, modifiers, and IME composition do not move slides.
    await tab.keyboard.press('ArrowLeft');
    await tab.keyboard.press('PageUp');
    await tab.keyboard.press('Control+ArrowRight');
    await tab.keyboard.press('Shift+Space');
    await dialog.evaluate((el: HTMLElement) => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true, isComposing: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true, keyCode: 229 }));
    });
    await dialog.getByText('1 / 3').waitFor({ timeout: 2_000 });

    // Single Space on focused Next button advances once (1 -> 2, never 1 -> 3).
    await next.focus();
    await tab.keyboard.press('Space');
    await dialog.getByText('2 / 3').waitFor({ timeout: 2_000 });
    await dialog.getByRole('heading', { level: 1, name: 'Rollout' }).waitFor({ timeout: 2_000 });
    await dialog.getByText('Friday, 10 am sharp').waitFor({ timeout: 2_000 });
    await dialog.getByText('Task view').waitFor({ timeout: 2_000 });
    await dialog.getByText('Exit to view in the document.').waitFor({ timeout: 2_000 });
    assert.equal((await dialog.getByRole('status').textContent())?.trim(), 'Slide 2 of 3: Rollout');

    // End jumps to slide 3 (table renders cleanly without leaking task-view secrets), Next disables, Home returns to slide 1.
    await tab.keyboard.press('End');
    await dialog.getByText('3 / 3').waitFor({ timeout: 2_000 });
    await dialog.getByRole('heading', { level: 1, name: 'Launch review' }).waitFor({ timeout: 2_000 });
    await dialog.getByRole('table').waitFor({ timeout: 2_000 });
    await dialog.getByRole('rowheader', { name: 'Area' }).waitFor({ timeout: 2_000 });
    await dialog.getByRole('cell', { name: 'Ready' }).waitFor({ timeout: 2_000 });
    assert.equal(await next.isDisabled(), true, 'clamped at end');
    await tab.keyboard.press('ArrowRight');
    await tab.keyboard.press('PageDown');
    await dialog.getByText('3 / 3').waitFor({ timeout: 2_000 });
    const dialogText = (await dialog.textContent()) ?? '';
    for (const secret of ['proj-secret-42', 'user-secret-7', 'p-tbl', 'p-tv']) {
      assert.equal(dialogText.includes(secret), false, `no leaked ${secret}`);
    }
    await tab.keyboard.press('Home');
    await dialog.getByText('1 / 3').waitFor({ timeout: 2_000 });

    // Clicking Next to the last slide or Previous to the first disables that button without losing dialog keyboard focus.
    await next.click();
    await dialog.getByText('2 / 3').waitFor({ timeout: 2_000 });
    await next.click();
    await dialog.getByText('3 / 3').waitFor({ timeout: 2_000 });
    assert.equal(await next.isDisabled(), true, 'Next disabled on last slide');
    await tab.keyboard.press('ArrowLeft');
    await dialog.getByText('2 / 3').waitFor({ timeout: 2_000 });
    await prev.click();
    await dialog.getByText('1 / 3').waitFor({ timeout: 2_000 });
    assert.equal(await prev.isDisabled(), true, 'Previous disabled on first slide');
    await tab.keyboard.press('ArrowRight');
    await dialog.getByText('2 / 3').waitFor({ timeout: 2_000 });

    // Escape closes and returns focus to More actions; underlying editor still holds the edit.
    await tab.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 5_000 });
    assert.equal(await activePresentTimers(tab), 0, 'timer cleared on Escape');
    await tab.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'More actions', undefined, { timeout: 3_000 });
    await tab.locator('.ProseMirror').getByText('Friday, 10 am sharp').waitFor({ timeout: 3_000 });
    assert.deepEqual(
      requests.slice(reqCountBefore).filter((r) => r.method !== 'GET' || !ABORTED_MOUNT_GETS.has(r.path)),
      [],
      'zero extra fetches or writes while presenting',
    );

    // Verify zero Yjs writes during Present open/navigate/exit and leaving owned fullscreen closes cleanly.
    await eventually(() => JSON.stringify(yDocToJson(doc)).includes('Friday, 10 am sharp'), 'edit synced', 5_000);
    const yBefore = JSON.stringify(yDocToJson(doc));
    await tab.evaluate(() => {
      let current: Element | null = null;
      const enterFullscreen = (el: Element) => { current = el; };
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => current });
      HTMLElement.prototype.requestFullscreen = function () {
        enterFullscreen(this);
        document.dispatchEvent(new Event('fullscreenchange'));
        return Promise.resolve();
      };
      document.exitFullscreen = () => {
        current = null;
        document.dispatchEvent(new Event('fullscreenchange'));
        return Promise.resolve();
      };
      (window as any).__leaveOwnedFullscreen = () => {
        current = null;
        document.dispatchEvent(new Event('fullscreenchange'));
      };
    });
    await tab.getByRole('button', { name: 'More actions' }).click();
    await tab.getByRole('menuitem', { name: 'Present' }).click();
    await dialog.waitFor({ timeout: 5_000 });
    await tab.keyboard.press('Space');
    await dialog.getByText('2 / 3').waitFor({ timeout: 2_000 });
    await tab.evaluate(() => (window as any).__leaveOwnedFullscreen());
    await dialog.waitFor({ state: 'detached', timeout: 5_000 });
    await tab.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'More actions', undefined, { timeout: 3_000 });
    assert.equal(JSON.stringify(yDocToJson(doc)), yBefore, 'zero Yjs writes from presenting');
    assert.deepEqual(errors, []);
    await tab.close();

    // Phone (390x844): sheet order, 374x210 stage, 8px gutters, 16px inset, 22/26 heading, 16/22 body, 48px controls, 44px targets.
    const phone = await open(browser, 390, {
      height: 844, touch: true, mobile: true,
      document: { live: false, title: 'Launch review', content_json: PRESENT_THREE_SLIDES },
      capabilities: { import_export_enabled: false },
      taskRows: [],
      ready: 'Friday, 10 am',
    });
    await ensureNameGuard(phone.tab);
    await phone.tab.getByRole('button', { name: 'More actions' }).click();
    const sheet = phone.tab.getByRole('dialog', { name: 'Document actions' });
    await sheet.waitFor({ timeout: 5_000 });
    assert.deepEqual((await sheet.getByRole('menuitem').allTextContents()).slice(0, 2), ['Copy link', 'Present']);
    await sheet.getByRole('menuitem', { name: 'Present' }).click();
    const phoneDialog = phone.tab.getByRole('dialog', { name: 'Presentation' });
    await phoneDialog.waitFor({ timeout: 5_000 });
    const phoneStage = phoneDialog.getByRole('region', { name: 'Slide 1 of 3' });
    const pBox = (await phoneStage.boundingBox())!;
    assert.ok(Math.abs(pBox.width - 374) <= 1.5 && Math.abs(pBox.height - 210.4) <= 1.5, `phone 16:9 stage: ${JSON.stringify(pBox)}`);
    assert.ok(Math.abs(pBox.x - 8) <= 1.5, `phone 8px gutter: x=${pBox.x}`);
    const pMetrics = await phone.tab.evaluate(() => {
      const dlg = document.querySelector('dialog')!;
      const sec = dlg.querySelector('section')!;
      const inset = sec.firstElementChild as HTMLElement;
      const h1 = sec.querySelector('h1')!;
      const li = sec.querySelector('li')!;
      const bar = dlg.querySelector('time')!.parentElement!.getBoundingClientRect();
      return {
        padding: getComputedStyle(inset).paddingTop,
        h1Size: getComputedStyle(h1).fontSize,
        h1Line: getComputedStyle(h1).lineHeight,
        bodySize: getComputedStyle(li).fontSize,
        bodyLine: getComputedStyle(li).lineHeight,
        barHeight: bar.height,
        barTop: bar.top,
        stageBottom: sec.getBoundingClientRect().bottom,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    assert.equal(pMetrics.padding, '16px');
    assert.deepEqual([pMetrics.h1Size, pMetrics.h1Line], ['22px', '26px']);
    assert.deepEqual([pMetrics.bodySize, pMetrics.bodyLine], ['16px', '22px']);
    assert.ok(Math.abs(pMetrics.barHeight - 48) <= 1.5, `48px control row: ${pMetrics.barHeight}`);
    assert.ok(pMetrics.barTop >= pMetrics.stageBottom - 0.5, 'separate control row below stage');
    assert.ok(pMetrics.overflow <= 0, `no sideways overflow: ${pMetrics.overflow}`);
    for (const name of ['Previous slide', 'Next slide', 'Exit']) {
      const size = await tapSize(phoneDialog.getByRole('button', { name }));
      assert.ok(size && size.width >= 44 - 0.5 && size.height >= 44 - 0.5, `${name}: ${JSON.stringify(size)}`);
    }
    await phoneDialog.getByRole('button', { name: 'Exit' }).click();
    await phoneDialog.waitFor({ state: 'detached', timeout: 5_000 });
    await phone.tab.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'More actions', undefined, { timeout: 3_000 });

    // 728-767px keeps the sheet.
    await phone.tab.setViewportSize({ width: 740, height: 800 });
    await phone.tab.getByRole('button', { name: 'More actions' }).click();
    const midSheet = phone.tab.getByRole('dialog', { name: 'Document actions' });
    await midSheet.waitFor({ timeout: 5_000 });
    assert.deepEqual((await midSheet.getByRole('menuitem').allTextContents()).slice(0, 2), ['Copy link', 'Present']);
    assert.deepEqual(phone.errors, []);
    await phone.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: phone 390x844 live editor captures latest keystroke with fullscreen denial and resumes editing after Exit', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    const doc = jsonToYDoc(PRESENT_THREE_SLIDES as never);
    const { tab, errors } = await open(browser, 390, {
      height: 844, touch: true, mobile: true,
      document: { live: true, title: 'Launch review', content_json: undefined },
      collab: { mode: 'sync', doc },
      capabilities: { import_export_enabled: false },
      taskRows: [],
      ready: 'Friday, 10 am',
    });
    await ensureNameGuard(tab);
    await tab.evaluate(() => {
      (window as any).__fsInsideDialog = false;
      HTMLElement.prototype.requestFullscreen = function () {
        (window as any).__fsInsideDialog = this.tagName !== 'DIALOG' && Boolean(this.closest('dialog'));
        return Promise.reject(new DOMException('Denied', 'NotAllowedError'));
      };
    });

    await tab.locator('.ProseMirror').getByText('Friday, 10 am').click();
    await tab.keyboard.press('End');
    await tab.keyboard.type(' mobile');
    await tab.getByRole('button', { name: 'More actions' }).click();
    const sheet = tab.getByRole('dialog', { name: 'Document actions' });
    await sheet.waitFor({ timeout: 5_000 });
    await sheet.getByRole('menuitem', { name: 'Present' }).click();
    const dialog = tab.getByRole('dialog', { name: 'Presentation' });
    await dialog.waitFor({ timeout: 5_000 });
    assert.equal(await tab.evaluate(() => (window as any).__fsInsideDialog), true, 'fullscreen requested on inner shell');

    const stageBox = (await dialog.getByRole('region', { name: 'Slide 1 of 3' }).boundingBox())!;
    assert.ok(Math.abs(stageBox.width - 374) <= 1.5 && Math.abs(stageBox.height - 210.4) <= 1.5, `live phone stage: ${JSON.stringify(stageBox)}`);
    const barHeight = await tab.evaluate(() => document.querySelector('dialog time')!.parentElement!.getBoundingClientRect().height);
    assert.ok(Math.abs(barHeight - 48) <= 1.5, `live phone 48px control row: ${barHeight}`);
    for (const name of ['Previous slide', 'Next slide', 'Exit']) {
      const size = await tapSize(dialog.getByRole('button', { name }));
      assert.ok(size && size.width >= 44 - 0.5 && size.height >= 44 - 0.5, `${name}: ${JSON.stringify(size)}`);
    }

    await dialog.getByRole('button', { name: 'Next slide' }).click();
    await dialog.getByText('Friday, 10 am mobile').waitFor({ timeout: 3_000 });
    await dialog.getByRole('button', { name: 'Exit' }).click();
    await dialog.waitFor({ state: 'detached', timeout: 5_000 });
    await tab.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'More actions', undefined, { timeout: 3_000 });

    await tab.locator('.ProseMirror').getByText('Friday, 10 am mobile').click();
    await tab.keyboard.press('End');
    await tab.keyboard.type(' edited');
    await tab.locator('.ProseMirror').getByText('Friday, 10 am mobile edited').waitFor({ timeout: 3_000 });
    await eventually(() => JSON.stringify(yDocToJson(doc)).includes('Friday, 10 am mobile edited'), 'live edit persisted after Exit', 5_000);
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: Present timer ticks with fake clock, resets on reopen, skips timer announcements, and resets overflow scroll on slide change', { timeout: 30_000 }, async () => {
  const browser = await launch();
  const longLines = (prefix: string) => Array.from({ length: 35 }, (_, i) => ({
    type: 'paragraph', content: [{ type: 'text', text: `${prefix} line ${i + 1} with enough words to overflow the stage.` }],
  }));
  const overflowDoc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Overflow one' }] },
      ...longLines('First'),
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Overflow two' }] },
      ...longLines('Second'),
    ],
  };
  try {
    const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
    await context.clock.install({ time: CLOCK_START });
    const { tab, errors } = await open({ newPage: () => context.newPage() }, 1280, {
      document: { live: false, title: 'Long deck', content_json: overflowDoc },
      capabilities: { import_export_enabled: false },
      ready: 'First line 1 with enough words to overflow the stage.',
    });
    await installIntervalTracker(tab);
    await pauseFakeClock(tab);

    await tab.getByRole('button', { name: 'More actions' }).click();
    await tab.getByRole('menuitem', { name: 'Present' }).click();
    const dialog = tab.getByRole('dialog', { name: 'Presentation' });
    await dialog.waitFor({ timeout: 5_000 });
    assert.equal((await dialog.locator('time').textContent())?.trim(), '00:00');
    assert.equal((await dialog.getByRole('status').textContent())?.trim(), 'Slide 1 of 2: Overflow one');

    await tab.clock.runFor(134_000);
    await dialog.locator('time', { hasText: '02:14' }).waitFor({ timeout: 3_000 });
    assert.equal((await dialog.getByRole('status').textContent())?.trim(), 'Slide 1 of 2: Overflow one', 'live region ignores timer ticks');

    // Overflow scrolls inside stage and resets to top when moving slides.
    const scrolled = await dialog.locator('section').evaluate((el: HTMLElement) => {
      el.scrollTop = 240;
      return { overflow: el.scrollHeight > el.clientHeight, top: el.scrollTop };
    });
    assert.equal(scrolled.overflow, true, 'slide overflows internally');
    assert.ok(scrolled.top > 0, 'slide scrolled down');
    await tab.keyboard.press('ArrowRight');
    await dialog.getByText('2 / 2').waitFor({ timeout: 2_000 });
    await tab.waitForFunction(() => document.querySelector('dialog section')?.scrollTop === 0, undefined, { timeout: 2_000 });

    // Exit clears interval; reopening resets timer to 00:00.
    await dialog.getByRole('button', { name: 'Exit' }).click();
    await dialog.waitFor({ state: 'detached', timeout: 5_000 });
    assert.equal(await activePresentTimers(tab), 0, 'interval cleared on exit');
    await tab.clock.runFor(20_000);

    await tab.getByRole('button', { name: 'More actions' }).click();
    await tab.getByRole('menuitem', { name: 'Present' }).click();
    await dialog.waitFor({ timeout: 5_000 });
    assert.equal((await dialog.locator('time').textContent())?.trim(), '00:00', 'timer reset on reopen');
    await tab.clock.runFor(5_000);
    await dialog.locator('time', { hasText: '00:05' }).waitFor({ timeout: 3_000 });
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

test('mounted: guest reader and paused workspace can Present only their current authorized body with zero extra fetches', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    // Guest viewer on stored copy (exports off).
    const guest = await open(browser, 1280, {
      viewerRole: 'guest',
      document: { live: false, role: 'view', title: 'Guest brief', content_json: CONTENT },
      capabilities: { import_export_enabled: false },
    });
    const guestBefore = guest.requests.length;
    await guest.tab.getByRole('button', { name: 'More actions' }).click();
    assert.deepEqual(await guest.tab.getByRole('menuitem').allTextContents(), ['Copy link', 'Present']);
    await guest.tab.getByRole('menuitem', { name: 'Present' }).click();
    const guestDialog = guest.tab.getByRole('dialog', { name: 'Presentation' });
    await guestDialog.waitFor({ timeout: 5_000 });
    await guestDialog.getByRole('heading', { level: 1, name: 'Goals' }).waitFor({ timeout: 2_000 });
    await guestDialog.getByText('Ship the checkout redesign.').waitFor({ timeout: 2_000 });
    await guest.tab.keyboard.press('Escape');
    await guestDialog.waitFor({ state: 'detached', timeout: 5_000 });
    assert.deepEqual(
      guest.requests.slice(guestBefore).filter((r) => r.method !== 'GET' || !ABORTED_MOUNT_GETS.has(r.path)),
      [],
      'guest Present triggers zero extra fetches',
    );
    assert.deepEqual(guest.versionPaths, [], 'guest never reads history');
    assert.deepEqual(guest.errors, []);
    await guest.tab.close();

    // Paused workspace fallback (live: true, collab closes 4503 paused, body from ?content=1).
    const paused = await open(browser, 1280, {
      document: { live: true, content_json: undefined, title: 'Paused spec' },
      collab: { mode: 'close', code: 4503, reason: 'paused' },
      content: () => ({ status: 200, body: { document: { ...DOCUMENT, live: true, title: 'Paused spec' } } }),
      capabilities: { import_export_enabled: false },
    });
    await paused.tab.getByText('This workspace is paused.').waitFor({ timeout: 5_000 });
    const pausedBefore = paused.requests.length;
    await paused.tab.getByRole('button', { name: 'More actions' }).click();
    await paused.tab.getByRole('menuitem', { name: 'Present' }).click();
    const pausedDialog = paused.tab.getByRole('dialog', { name: 'Presentation' });
    await pausedDialog.waitFor({ timeout: 5_000 });
    await pausedDialog.getByText('Ship the checkout redesign.').waitFor({ timeout: 2_000 });
    await pausedDialog.getByRole('button', { name: 'Exit' }).click();
    await pausedDialog.waitFor({ state: 'detached', timeout: 5_000 });
    assert.deepEqual(
      paused.requests.slice(pausedBefore).filter((r) => r.method !== 'GET' || !ABORTED_MOUNT_GETS.has(r.path)),
      [],
      'paused Present triggers zero extra fetches',
    );
    assert.deepEqual(paused.errors, []);
    await paused.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: mid-slide 403/404, live 4403 revocation, and session loss discard presentation immediately with zero residual content, timers, or writes', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    // 403 and 404 mid-slide on stored fallback.
    for (const status of [403, 404] as const) {
      let lost = false;
      let contentReads = 0;
      const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
      await context.clock.install({ time: CLOCK_START });
      const secretBody = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `Confidential ${status} slide` }] }] };
      const { tab, errors, requests } = await open({ newPage: () => context.newPage() }, 1280, {
        document: { live: true, content_json: undefined },
        collab: { mode: 'close', code: 4503, reason: 'paused' },
        content: () => {
          contentReads += 1;
          return lost
            ? { status, body: { error: 'Document not found', code: 'NOT_FOUND' } }
            : { status: 200, body: { document: { ...DOCUMENT, live: true, content_json: secretBody } } };
        },
        ready: `Confidential ${status} slide`,
      });
      await installIntervalTracker(tab);
      await pauseFakeClock(tab);
      await tab.getByRole('button', { name: 'More actions' }).click();
      await tab.getByRole('menuitem', { name: 'Present' }).click();
      const dialog = tab.getByRole('dialog', { name: 'Presentation' });
      await dialog.getByText(`Confidential ${status} slide`).waitFor({ timeout: 3_000 });

      const beforeReads = contentReads;
      lost = true;
      await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
      await tab.clock.runFor(16_000);
      await eventually(() => contentReads > beforeReads, `${status}: fallback revalidation requested`, 5_000);
      assert.ok(contentReads > beforeReads, `${status}: revalidation counter incremented`);
      await tab.getByText("You don't have access to this document").waitFor({ timeout: 5_000 });
      assert.equal(await tab.locator('dialog').count(), 0, `${status}: presentation removed`);
      assert.equal((await tab.content()).includes(`Confidential ${status} slide`), false, `${status}: zero residual content`);
      assert.equal(await activePresentTimers(tab), 0, `${status}: timer cleared`);
      assert.equal(requests.filter((r) => r.method !== 'GET').length, 0, `${status}: zero writes`);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // Live WebSocket 4403 revocation mid-slide.
    const { doc } = serverDoc('Live confidential slide');
    let down: boolean | { code: number; reason: string } = false;
    const live = await open(browser, 1280, {
      document: { live: true, content_json: undefined },
      collab: { mode: 'sync', doc, down: () => down },
      ready: 'Live confidential slide',
    });
    await installIntervalTracker(live.tab);
    const yBefore = JSON.stringify(yDocToJson(doc));
    await live.tab.getByRole('button', { name: 'More actions' }).click();
    await live.tab.getByRole('menuitem', { name: 'Present' }).click();
    const liveDialog = live.tab.getByRole('dialog', { name: 'Presentation' });
    await liveDialog.getByText('Live confidential slide').waitFor({ timeout: 3_000 });

    down = { code: 4403, reason: 'no_access' };
    await live.sockets.at(-1).close({ code: 4403, reason: 'no_access' });
    await live.tab.getByText("You don't have access to this document").waitFor({ timeout: 5_000 });
    assert.equal(await live.tab.locator('dialog').count(), 0, 'live 4403: presentation removed');
    assert.equal((await live.tab.content()).includes('Live confidential slide'), false, 'live 4403: zero residual content');
    assert.equal(await activePresentTimers(live.tab), 0, 'live 4403: timer cleared');
    assert.equal(JSON.stringify(yDocToJson(doc)), yBefore, 'live 4403: zero Yjs writes');
    assert.equal(live.requests.filter((r) => r.method !== 'GET').length, 0, 'live 4403: zero API writes');
    assert.deepEqual(live.errors, []);
    await live.tab.close();

    // Session loss, role change, and route unmount discard presentation immediately.
    const signed = await open(browser, 1280, {
      document: { live: false, content_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Session secret slide' }] }] } },
      ready: 'Session secret slide',
    });
    await installIntervalTracker(signed.tab);
    await signed.tab.getByRole('button', { name: 'More actions' }).click();
    await signed.tab.getByRole('menuitem', { name: 'Present' }).click();
    await signed.tab.getByRole('dialog', { name: 'Presentation' }).getByText('Session secret slide').waitFor({ timeout: 3_000 });
    await signed.tab.evaluate(() => {
      const other = document.body.appendChild(document.createElement('iframe'));
      other.contentWindow!.localStorage.clear();
    });
    await signed.tab.locator('dialog').waitFor({ state: 'detached', timeout: 5_000 });
    assert.equal((await signed.tab.content()).includes('Session secret slide'), false, 'session loss: zero residual content');
    assert.equal(await activePresentTimers(signed.tab), 0, 'session loss: timer cleared');
    assert.deepEqual(signed.errors, []);
    await signed.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: role change and leaving the document discard the presentation snapshot and clear its timer', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    // Metadata role change (edit -> view) discards snapshot and never reopens if role changes back.
    let role: 'edit' | 'view' = 'edit';
    let docReads = 0;
    const roleBody = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Role gated slide' }] }] };
    const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
    await context.clock.install({ time: CLOCK_START });
    const gated = await open({ newPage: () => context.newPage() }, 1280, {
      documentReply: () => {
        docReads += 1;
        return { status: 200, body: { document: { ...DOCUMENT, live: false, role, content_json: roleBody } } };
      },
      ready: 'Role gated slide',
    });
    await installIntervalTracker(gated.tab);
    await pauseFakeClock(gated.tab);
    await gated.tab.getByRole('button', { name: 'More actions' }).click();
    await gated.tab.getByRole('menuitem', { name: 'Present' }).click();
    await gated.tab.getByRole('dialog', { name: 'Presentation' }).getByText('Role gated slide').waitFor({ timeout: 3_000 });

    const beforeView = docReads;
    role = 'view';
    await gated.tab.clock.runFor(5_500);
    await gated.tab.evaluate(() => window.dispatchEvent(new Event('focus')));
    await gated.tab.clock.runFor(100);
    await eventually(() => docReads > beforeView, 'metadata role downgrade revalidation requested', 5_000);
    assert.ok(docReads > beforeView);
    await gated.tab.locator('dialog').waitFor({ state: 'detached', timeout: 5_000 });
    assert.equal(await activePresentTimers(gated.tab), 0, 'role change: timer cleared');
    const beforeEdit = docReads;
    role = 'edit';
    await gated.tab.clock.runFor(5_500);
    await gated.tab.evaluate(() => window.dispatchEvent(new Event('focus')));
    await gated.tab.clock.runFor(100);
    await eventually(() => docReads > beforeEdit, 'metadata role restore revalidation requested', 5_000);
    await gated.tab.getByRole('button', { name: 'Share' }).waitFor({ timeout: 3_000 });
    assert.equal(await gated.tab.locator('dialog').count(), 0, 'discarded snapshot stays closed');
    assert.deepEqual(gated.errors, []);
    await context.close();

    // Background 15 s polling without focus closes presentation on role downgrade even while comments re-render every 10 s.
    let pollRole: 'edit' | 'view' = 'edit';
    let pollDocReads = 0;
    let pollCommentReads = 0;
    const pollContext = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
    await pollContext.clock.install({ time: CLOCK_START });
    const polled = await open({ newPage: () => pollContext.newPage() }, 1280, {
      documentReply: () => {
        pollDocReads += 1;
        return { status: 200, body: { document: { ...DOCUMENT, live: false, role: pollRole, content_json: roleBody } } };
      },
      comments: () => {
        pollCommentReads += 1;
        const ts = new Date(CLOCK_START.getTime() + pollCommentReads * 1_000).toISOString();
        return [{
          id: `c-${pollCommentReads}`,
          document_id: 'doc1',
          block_id: 'b1',
          anchor: null,
          status: 'open',
          author_id: 'u-ana',
          author: { id: 'u-ana', name: 'Ana Rao', kind: 'human' },
          agent: { id: null, name: null, kind: null },
          body_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `Comment ${pollCommentReads}` }] }] },
          created_at: ts,
          updated_at: ts,
          replies: [],
        }];
      },
      ready: 'Role gated slide',
    });
    await installIntervalTracker(polled.tab);
    await pauseFakeClock(polled.tab);
    await polled.tab.getByRole('button', { name: 'More actions' }).click();
    await polled.tab.getByRole('menuitem', { name: 'Present' }).click();
    await polled.tab.getByRole('dialog', { name: 'Presentation' }).getByText('Role gated slide').waitFor({ timeout: 3_000 });

    const beforePollDoc = pollDocReads;
    const beforePollComments = pollCommentReads;
    pollRole = 'view';
    await polled.tab.clock.runFor(10_500);
    await eventually(() => pollCommentReads > beforePollComments, 'comments poll re-rendered DocumentPage', 5_000);
    await polled.tab.clock.runFor(6_000);
    await eventually(() => pollDocReads > beforePollDoc, 'background 15 s role downgrade poll requested without focus', 5_000);
    assert.ok(pollDocReads > beforePollDoc);
    await polled.tab.locator('dialog').waitFor({ state: 'detached', timeout: 5_000 });
    assert.equal(await activePresentTimers(polled.tab), 0, 'polling role change: timer cleared');
    assert.deepEqual(polled.errors, []);
    await pollContext.close();

    // Fallback 200 refresh role change (content?1 role edit -> view while metadata stays edit) closes presentation.
    let fallbackRole: 'edit' | 'view' = 'edit';
    let fallbackReads = 0;
    const fbContext = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
    await fbContext.clock.install({ time: CLOCK_START });
    const fb = await open({ newPage: () => fbContext.newPage() }, 1280, {
      document: { live: true, role: 'edit', content_json: undefined },
      collab: { mode: 'close', code: 4503, reason: 'paused' },
      content: () => {
        fallbackReads += 1;
        return { status: 200, body: { document: { ...DOCUMENT, live: true, role: fallbackRole, content_json: roleBody } } };
      },
      ready: 'Role gated slide',
    });
    await installIntervalTracker(fb.tab);
    await pauseFakeClock(fb.tab);
    await fb.tab.getByRole('button', { name: 'More actions' }).click();
    await fb.tab.getByRole('menuitem', { name: 'Present' }).click();
    await fb.tab.getByRole('dialog', { name: 'Presentation' }).getByText('Role gated slide').waitFor({ timeout: 3_000 });

    const beforeFallback = fallbackReads;
    fallbackRole = 'view';
    await fb.tab.clock.runFor(5_500);
    await fb.tab.evaluate(() => window.dispatchEvent(new Event('focus')));
    await fb.tab.clock.runFor(100);
    await eventually(() => fallbackReads > beforeFallback, 'fallback role change revalidation requested', 5_000);
    assert.ok(fallbackReads > beforeFallback);
    await fb.tab.locator('dialog').waitFor({ state: 'detached', timeout: 5_000 });
    assert.equal(await activePresentTimers(fb.tab), 0, 'fallback role change: timer cleared');
    assert.deepEqual(fb.errors, []);
    await fbContext.close();

    // Unmount (navigating to another page) closes presentation and clears timer.
    const nav = await open(browser, 1280, {
      document: { live: false, content_json: roleBody },
      ready: 'Role gated slide',
    });
    await installIntervalTracker(nav.tab);
    await nav.tab.getByRole('button', { name: 'More actions' }).click();
    await nav.tab.getByRole('menuitem', { name: 'Present' }).click();
    await nav.tab.getByRole('dialog', { name: 'Presentation' }).waitFor({ timeout: 3_000 });
    await LEAVE.link!(nav.tab);
    await nav.tab.getByText('Another page').waitFor({ timeout: 5_000 });
    assert.equal(await nav.tab.locator('dialog').count(), 0, 'unmount removes dialog');
    assert.equal(await activePresentTimers(nav.tab), 0, 'unmount clears timer');
    assert.deepEqual(nav.errors, []);
    await nav.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: Present is excluded for spreadsheets, History, and suggestion review previews', { timeout: 30_000 }, async () => {
  const browser = await launch();
  try {
    // Spreadsheet exclusion.
    const snapshot = createEmptySnapshot();
    const sheet = await open(browser, 1280, {
      document: {
        live: false, kind: 'spreadsheet', content_json: undefined,
        sheet: { snapshot, computed: evaluateSheet(snapshot), row_count: 1, col_count: 1, populated_cell_count: 0 },
      },
      ready: null,
    });
    await sheet.tab.getByRole('gridcell').first().waitFor({ timeout: 5_000 });
    await sheet.tab.getByRole('button', { name: 'More actions' }).click();
    await sheet.tab.getByRole('menuitem', { name: 'Copy link' }).waitFor({ timeout: 3_000 });
    assert.equal(await sheet.tab.getByRole('menuitem', { name: 'Present' }).count(), 0, 'no Present on spreadsheets');
    assert.deepEqual(sheet.errors, []);
    await sheet.tab.close();

    // History open exclusion (restores once History closes).
    const history = await open(browser, 1280, { capabilities: { import_export_enabled: false } });
    await history.tab.getByRole('button', { name: 'History' }).click();
    const panel = history.tab.getByRole('complementary', { name: 'Document panel' });
    await panel.getByText('Sent to client, v2').waitFor({ timeout: 5_000 });
    assert.equal(await panel.getByRole('button', { name: 'Present' }).count(), 0, 'no Present inside History panel');
    await history.tab.getByRole('button', { name: 'More actions' }).click();
    await history.tab.getByRole('menuitem', { name: 'Copy link' }).waitFor({ timeout: 3_000 });
    assert.equal(await history.tab.getByRole('menuitem', { name: 'Present' }).count(), 0, 'no Present while History is open');
    await history.tab.keyboard.press('Escape');
    await panel.getByRole('button', { name: 'Close panel' }).click();
    await history.tab.getByRole('button', { name: 'More actions' }).click();
    await history.tab.getByRole('menuitem', { name: 'Present' }).waitFor({ timeout: 3_000 });
    assert.deepEqual(history.errors, []);
    await history.tab.close();

    // Review preview exclusion (?review=s1).
    const review = await open(browser, 1280, { path: '/d/doc1?review=s1', capabilities: { import_export_enabled: false } });
    const aside = review.tab.getByRole('complementary', { name: 'Suggested changes' });
    await aside.waitFor({ timeout: 5_000 });
    assert.equal(await aside.getByRole('button', { name: 'Present' }).count(), 0, 'no Present inside review panel');
    await review.tab.getByRole('button', { name: 'More actions' }).click();
    await review.tab.getByRole('menuitem', { name: 'Copy link' }).waitFor({ timeout: 3_000 });
    assert.equal(await review.tab.getByRole('menuitem', { name: 'Present' }).count(), 0, 'no Present while reviewing');
    assert.deepEqual(review.errors, []);
    await review.tab.close();
  } finally {
    await browser.close();
  }
});

interface PresentBlobTracker {
  created: string[];
  revoked: string[];
  caches?: Array<{ origin: string; pathname: string; cache: string | undefined }>;
}

interface PresentTestWindow extends Window {
  __presentBlobs?: PresentBlobTracker;
  __rapidBlobs?: PresentBlobTracker;
  __sessionBlobs?: PresentBlobTracker;
  __deftSetSessionScope?: (scope: string | null) => void;
  __deftSetSessionRole?: (role: string | null) => void;
}

test('mounted: Present loads authorized fileId pictures with blob cleanup, keeps alt strictly on img without visible captions, handles errors safely, fits large images across viewports, and blocks unsafe schemes', { timeout: 30_000 }, async () => {
  const browser = await launch();
  const uploadedFilenameAlt = 'quarterly-metrics-2026.png';
  const pictureDoc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Slide one pictures' }] },
      { type: 'image', attrs: { fileId: 'f-ok', alt: uploadedFilenameAlt, caption: 'Ignored caption text' } },
      { type: 'image', attrs: { fileId: 'f-403', alt: 'Hidden 403 alt' } },
      { type: 'image', attrs: { fileId: 'f-404', alt: 'Hidden 404 alt' } },
      { type: 'image', attrs: { fileId: 'f-network', alt: 'Hidden network alt' } },
      { type: 'image', attrs: { fileId: 'f-corrupt', alt: 'Hidden corrupt alt' } },
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Slide two picture' }] },
      { type: 'image', attrs: { fileId: 'f-slide2', alt: 'Second slide chart' } },
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Slide three external' }] },
      { type: 'image', attrs: { src: 'https://images.example/good.png', alt: 'External photo' } },
      { type: 'image', attrs: { src: 'https://images.example/broken.png', alt: 'Broken external alt' } },
      { type: 'image', attrs: { src: 'http://insecure.example/x.png', alt: 'Blocked http alt' } },
      { type: 'image', attrs: { src: 'javascript:alert(1)', alt: 'Blocked js alt' } },
      { type: 'image', attrs: { src: 'data:image/png;base64,iVBORw0KGgo=', alt: 'Blocked data alt' } },
      { type: 'image', attrs: { src: '/api/files/f-relative', alt: 'Blocked relative alt' } },
      { type: 'image', attrs: { src: '\u00A0https://images.example/nbsp.png', alt: 'Blocked nbsp alt' } },
      { type: 'image', attrs: { fileId: '   ', src: 'https://images.example/ws-fallback.png', alt: 'Blocked ws fallback alt' } },
      { type: 'image', attrs: { src: 'deft-embed:figma/design/SecretFigmaKey123456789012', alt: 'Secret board name' } },
    ],
  };
  try {
    const fileCalls: Array<{ id: string; auth: string | undefined }> = [];
    const { tab, errors, externalRequests } = await open(browser, 1280, {
      document: { live: false, title: 'Pictures deck', content_json: pictureDoc },
      capabilities: { import_export_enabled: false },
      file: (id, headers) => {
        fileCalls.push({ id, auth: headers.authorization });
        if (id === 'f-ok' || id === 'f-slide2') return { status: 200, bytes: PNG_800X600 };
        if (id === 'f-corrupt') return { status: 200, bytes: Buffer.from('not-a-valid-png'), contentType: 'image/png' };
        if (id === 'f-network') return null;
        if (id === 'f-403') return { status: 403, body: { error: 'Forbidden', code: 'FORBIDDEN' } };
        return { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } };
      },
      external: (url) => {
        if (url.href === 'https://images.example/good.png') return { status: 200, bytes: PNG_800X600 };
        if (url.href === 'https://images.example/broken.png') return { status: 404, body: { error: 'Not found' } };
        return null;
      },
      ready: 'Slide one pictures',
    });

    await tab.waitForFunction(
      () => Boolean(
        document.querySelector('.ProseMirror [data-document-image] img[src^="blob:"]')
        && document.querySelector('.ProseMirror [data-document-image] img[alt="Second slide chart"][src^="blob:"]')
        && document.querySelector('.ProseMirror [data-document-image] img[alt="Hidden corrupt alt"][src^="blob:"]'),
      ),
      undefined,
      { timeout: 5_000 },
    );

    await tab.evaluate(() => {
      const created: string[] = [];
      const revoked: string[] = [];
      const caches: Array<{ origin: string; pathname: string; cache: string | undefined }> = [];
      const origCreate = URL.createObjectURL.bind(URL);
      const origRevoke = URL.revokeObjectURL.bind(URL);
      const origFetch = window.fetch.bind(window);
      const win = window as PresentTestWindow;
      win.__presentBlobs = { created, revoked, caches };
      URL.createObjectURL = (obj: Blob | MediaSource) => {
        const url = origCreate(obj);
        created.push(url);
        return url;
      };
      URL.revokeObjectURL = (url: string) => {
        revoked.push(url);
        origRevoke(url);
      };
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        try {
          const parsed = new URL(raw, window.location.origin);
          if (parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/files/')) {
            caches.push({ origin: parsed.origin, pathname: parsed.pathname, cache: init?.cache });
          }
        } catch {
          // ignore unparseable URLs
        }
        return origFetch(input, init);
      };
    });

    const fileStart = fileCalls.length;
    await tab.getByRole('button', { name: 'More actions' }).click();
    await tab.getByRole('menuitem', { name: 'Present' }).click();
    const dialog = tab.getByRole('dialog', { name: 'Presentation' });
    await dialog.waitFor({ timeout: 5_000 });

    // Slide 1: f-ok renders as 800x600 blob image with no-store auth fetch; alt stays strictly on <img> with no visible <figcaption>.
    const slide1Img = dialog.locator(`img[alt="${uploadedFilenameAlt}"]`);
    await slide1Img.waitFor({ timeout: 5_000 });
    await tab.waitForFunction((expectedAlt: string) => {
      const img = document.querySelector<HTMLImageElement>(`dialog img[alt="${expectedAlt}"]`);
      return Boolean(img && img.src.startsWith('blob:') && img.complete && img.naturalWidth === 800 && img.naturalHeight === 600);
    }, uploadedFilenameAlt, { timeout: 5_000 });
    assert.equal(await dialog.locator('figcaption').count(), 0, 'alt is never rendered as visible figcaption');
    assert.equal(await dialog.locator('figure').count(), 0, 'image does not wrap in a captioned figure');
    await eventually(async () => (await dialog.getByText('Image not available').count()) === 4, '403, 404, network failure, and decode error unavailable shown', 5_000);
    const slide1Alts = await tab.evaluate(() => Array.from(document.querySelectorAll('dialog img')).map((img) => img.getAttribute('alt') ?? ''));
    assert.deepEqual(slide1Alts, [uploadedFilenameAlt], 'only authorized decoded image keeps an img element and alt attribute');
    const slide1Text = (await dialog.textContent()) ?? '';
    for (const forbidden of [uploadedFilenameAlt, 'Ignored caption text', 'Hidden 403 alt', 'Hidden 404 alt', 'Hidden network alt', 'Hidden corrupt alt']) {
      assert.equal(slide1Text.includes(forbidden), false, `slide 1 text must not leak ${forbidden}`);
    }
    const slide1Calls = fileCalls.slice(fileStart);
    assert.ok(slide1Calls.some((c) => c.id === 'f-ok' && typeof c.auth === 'string' && c.auth.startsWith('Bearer ')), 'f-ok fetched with viewer auth');
    assert.ok(slide1Calls.some((c) => c.id === 'f-network'), 'f-network attempted');
    assert.ok(slide1Calls.some((c) => c.id === 'f-corrupt'), 'f-corrupt attempted');
    assert.equal(slide1Calls.some((c) => c.id === 'f-slide2'), false, 'unshown slide 2 image not fetched on slide 1');
    const trackedFetch: PresentBlobTracker = await tab.evaluate(() => (window as PresentTestWindow).__presentBlobs!);
    assert.ok(
      trackedFetch.caches?.some((c) => c.origin === ORIGIN && c.pathname === '/api/files/f-ok' && c.cache === 'no-store'),
      'fileId fetch uses cache: no-store',
    );
    const slide1BlobUrl = await slide1Img.getAttribute('src');
    assert.ok(slide1BlobUrl?.startsWith('blob:'));
    const desktopOverflowWhileOpen = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(desktopOverflowWhileOpen <= 0, `desktop overflow while presenting: ${desktopOverflowWhileOpen}px`);

    // Navigate to Slide 2: slide 1 blob URL is revoked and slide 2 image fetches with viewer auth.
    await tab.keyboard.press('ArrowRight');
    await dialog.getByText('2 / 3').waitFor({ timeout: 2_000 });
    const slide2Img = dialog.locator('img[alt="Second slide chart"]');
    await slide2Img.waitFor({ timeout: 5_000 });
    await tab.waitForFunction(() => {
      const img = document.querySelector<HTMLImageElement>('dialog img[alt="Second slide chart"]');
      return Boolean(img && img.src.startsWith('blob:') && img.complete && img.naturalWidth === 800 && img.naturalHeight === 600);
    }, undefined, { timeout: 5_000 });
    const afterSlide2Blobs: PresentBlobTracker = await tab.evaluate(() => (window as PresentTestWindow).__presentBlobs!);
    assert.equal(afterSlide2Blobs.revoked.includes(slide1BlobUrl!), true, 'slide 1 blob URL revoked on slide change');
    const slide2Calls = fileCalls.slice(fileStart);
    assert.ok(slide2Calls.some((c) => c.id === 'f-slide2' && typeof c.auth === 'string' && c.auth.startsWith('Bearer ')), 'f-slide2 fetched with viewer auth');
    const slide2BlobUrl = await slide2Img.getAttribute('src');
    assert.ok(slide2BlobUrl?.startsWith('blob:'));

    // Navigate to Slide 3: slide 2 blob URL revoked; https renders with no-referrer and no visible figcaption; broken https and blocked schemes show unavailable without leaking alt attributes.
    await tab.keyboard.press('ArrowRight');
    await dialog.getByText('3 / 3').waitFor({ timeout: 2_000 });
    const extImg = dialog.locator('img[alt="External photo"]');
    await extImg.waitFor({ timeout: 5_000 });
    assert.equal(await extImg.getAttribute('referrerpolicy'), 'no-referrer');
    assert.equal(await dialog.locator('figcaption').count(), 0, 'external image renders no figcaption');
    await tab.waitForFunction(() => {
      const img = document.querySelector<HTMLImageElement>('dialog img[alt="External photo"]');
      return Boolean(img && img.complete && img.naturalWidth === 800 && img.naturalHeight === 600);
    }, undefined, { timeout: 5_000 });
    await eventually(async () => (await dialog.getByText('Image not available').count()) === 7, 'broken https and blocked images unavailable', 5_000);
    await dialog.getByText('Embed', { exact: true }).waitFor({ timeout: 2_000 });
    const slide3Alts = await tab.evaluate(() => Array.from(document.querySelectorAll('dialog img')).map((img) => img.getAttribute('alt') ?? ''));
    assert.deepEqual(slide3Alts, ['External photo'], 'broken and blocked external images do not leave img alt attributes in DOM');
    const slide3Text = (await dialog.textContent()) ?? '';
    for (const forbidden of [
      'External photo', 'Broken external alt', 'Blocked http alt', 'Blocked js alt', 'Blocked data alt',
      'Blocked relative alt', 'Blocked nbsp alt', 'Blocked ws fallback alt',
      'SecretFigmaKey123456789012', 'Secret board name',
    ]) {
      assert.equal(slide3Text.includes(forbidden), false, `slide 3 must not leak ${forbidden}`);
    }
    const goodReq = externalRequests.find((r) => r.url === 'https://images.example/good.png');
    assert.ok(goodReq, 'https external image requested');
    assert.equal(goodReq?.referer, undefined, 'no Referer header sent with no-referrer');
    assert.equal(externalRequests.some((r) => new URL(r.url).origin === 'http://insecure.example'), false, 'http image never requested');
    assert.equal(externalRequests.some((r) => r.url === 'https://images.example/nbsp.png'), false, 'nbsp-prefixed https image never requested');
    assert.equal(externalRequests.some((r) => r.url === 'https://images.example/ws-fallback.png'), false, 'whitespace-only fileId never falls back to external src');
    assert.equal(fileCalls.some((c) => c.id === 'f-relative'), false, 'relative /api/files src never requested');
    const afterSlide3Blobs: PresentBlobTracker = await tab.evaluate(() => (window as PresentTestWindow).__presentBlobs!);
    assert.equal(afterSlide3Blobs.revoked.includes(slide2BlobUrl!), true, 'slide 2 blob URL revoked on slide change');
    assert.equal(afterSlide3Blobs.created.every((u) => afterSlide3Blobs.revoked.includes(u)), true, 'every slide blob URL revoked');

    await tab.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 5_000 });
    assert.deepEqual(errors, []);
    await tab.close();

    // Tall 600x900 image fits inside the 16:9 stage below the heading on desktop (1280x800), portrait tablet (768x1024), and phone (390x844).
    const fitViewports = [
      { label: 'desktop', width: 1280, height: 800, touch: false, mobile: false },
      { label: 'portrait', width: 768, height: 1024, touch: true, mobile: false },
      { label: 'phone', width: 390, height: 844, touch: true, mobile: true },
    ] as const;
    for (const vp of fitViewports) {
      const view = await open(browser, vp.width, {
        height: vp.height,
        touch: vp.touch,
        mobile: vp.mobile,
        document: {
          live: false,
          title: 'Stage fit deck',
          content_json: {
            type: 'doc',
            content: [
              { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Tall visual' }] },
              { type: 'image', attrs: { fileId: 'f-tall', alt: 'Tall diagram' } },
            ],
          },
        },
        capabilities: { import_export_enabled: false },
        file: () => ({ status: 200, bytes: PNG_600X900 }),
        ready: 'Tall visual',
      });
      if (vp.mobile) await ensureNameGuard(view.tab);
      await view.tab.getByRole('button', { name: 'More actions' }).click();
      if (vp.mobile) {
        await view.tab.getByRole('dialog', { name: 'Document actions' }).getByRole('menuitem', { name: 'Present' }).click();
      } else {
        await view.tab.getByRole('menuitem', { name: 'Present' }).click();
      }
      const presentDialog = view.tab.getByRole('dialog', { name: 'Presentation' });
      await presentDialog.locator('img[alt="Tall diagram"]').waitFor({ timeout: 5_000 });
      await view.tab.waitForFunction(() => {
        const img = document.querySelector<HTMLImageElement>('dialog img[alt="Tall diagram"]');
        return Boolean(img && img.complete && img.naturalWidth === 600 && img.naturalHeight === 900);
      }, undefined, { timeout: 5_000 });
      const fit = await view.tab.evaluate(() => {
        const sec = document.querySelector('dialog section')!.getBoundingClientRect();
        const h1 = document.querySelector('dialog h1')!.getBoundingClientRect();
        const img = document.querySelector('dialog img[alt="Tall diagram"]')!.getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          stageWidth: sec.width,
          stageHeight: sec.height,
          imgHeight: img.height,
          belowHeading: img.top >= h1.bottom - 1,
          fitsWidth: img.right <= sec.right + 1,
          fitsHeight: img.bottom <= sec.bottom + 1 && img.height <= sec.height * 0.55,
        };
      });
      assert.ok(fit.overflow <= 0, `${vp.label}: overflow ${fit.overflow}px`);
      assert.equal(fit.belowHeading, true, `${vp.label}: tall image sits below heading`);
      assert.equal(fit.fitsWidth, true, `${vp.label}: tall image fits within stage width`);
      assert.equal(fit.fitsHeight, true, `${vp.label}: tall image (${fit.imgHeight}px) fits inside 16:9 stage height (${fit.stageHeight}px)`);
      assert.deepEqual(view.errors, [], `${vp.label}: zero page errors`);
      await view.tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('mounted: Present exposes accessible loading semantics, prevents stale blob leaks, and revokes already-displayed blobs on cross-tab StorageEvent and same-window session replacement', { timeout: 45_000 }, async () => {
  const browser = await launch();
  try {
    let resolveSlide1!: (reply: Reply | null) => void;
    let resolveSlide2!: (reply: Reply | null) => void;
    let slide1Requested = false;
    let slide2Requested = false;
    let presentActive = false;

    const rapidDoc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Rapid one' }] },
        { type: 'image', attrs: { fileId: 'f-rapid-1', alt: 'Rapid img 1' } },
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Rapid two' }] },
        { type: 'image', attrs: { fileId: 'f-rapid-2', alt: 'Rapid img 2' } },
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Rapid three' }] },
        { type: 'image', attrs: { fileId: 'f-rapid-3', alt: 'Rapid img 3' } },
      ],
    };

    const rapid = await open(browser, 1280, {
      document: { live: false, title: 'Rapid deck', content_json: rapidDoc },
      capabilities: { import_export_enabled: false },
      file: (id) => {
        if (!presentActive) return { status: 200, bytes: PNG };
        if (id === 'f-rapid-1') {
          slide1Requested = true;
          return new Promise<Reply | null>((resolve) => { resolveSlide1 = resolve; });
        }
        if (id === 'f-rapid-2') {
          slide2Requested = true;
          return new Promise<Reply | null>((resolve) => { resolveSlide2 = resolve; });
        }
        return { status: 200, bytes: PNG_800X600 };
      },
      ready: 'Rapid one',
    });

    await rapid.tab.waitForFunction(
      () => document.querySelectorAll('.ProseMirror [data-document-image] img[src^="blob:"]').length === 3,
      undefined,
      { timeout: 5_000 },
    );
    await rapid.tab.evaluate(() => {
      const created: string[] = [];
      const revoked: string[] = [];
      const origCreate = URL.createObjectURL.bind(URL);
      const origRevoke = URL.revokeObjectURL.bind(URL);
      const win = window as PresentTestWindow;
      win.__rapidBlobs = { created, revoked };
      URL.createObjectURL = (obj: Blob | MediaSource) => {
        const url = origCreate(obj);
        created.push(url);
        return url;
      };
      URL.revokeObjectURL = (url: string) => {
        revoked.push(url);
        origRevoke(url);
      };
    });

    presentActive = true;
    await rapid.tab.getByRole('button', { name: 'More actions' }).click();
    await rapid.tab.getByRole('menuitem', { name: 'Present' }).click();
    const rapidDialog = rapid.tab.getByRole('dialog', { name: 'Presentation' });
    await rapidDialog.waitFor({ timeout: 5_000 });
    await eventually(() => slide1Requested, 'slide 1 fetch started', 3_000);

    // Loading placeholder exposes role="img" aria-label="Loading image" while preserving the single status live region.
    const loadingPlaceholder = rapidDialog.getByRole('img', { name: 'Loading image' });
    await loadingPlaceholder.waitFor({ timeout: 3_000 });
    assert.equal(await loadingPlaceholder.getAttribute('aria-busy'), 'true');
    assert.equal(await rapidDialog.getByRole('status').count(), 1, 'single presentation status live region preserved');

    await rapid.tab.keyboard.press('ArrowRight');
    await rapidDialog.getByText('2 / 3').waitFor({ timeout: 2_000 });
    await eventually(() => slide2Requested, 'slide 2 fetch started', 3_000);

    await rapid.tab.keyboard.press('ArrowRight');
    await rapidDialog.getByText('3 / 3').waitFor({ timeout: 2_000 });
    await rapidDialog.locator('img[alt="Rapid img 3"]').waitFor({ timeout: 5_000 });

    resolveSlide1({ status: 200, bytes: PNG_800X600 });
    resolveSlide2({ status: 200, bytes: PNG_800X600 });
    await rapid.tab.waitForFunction(() => {
      const img = document.querySelector<HTMLImageElement>('dialog img[alt="Rapid img 3"]');
      return Boolean(img && img.complete && img.naturalWidth === 800);
    }, undefined, { timeout: 5_000 });

    const rapidAlts = await rapid.tab.evaluate(() => Array.from(document.querySelectorAll('dialog img')).map((img) => img.getAttribute('alt') ?? ''));
    assert.deepEqual(rapidAlts, ['Rapid img 3'], 'only the active slide image is shown');
    const blobsBeforeClose: PresentBlobTracker = await rapid.tab.evaluate(() => (window as PresentTestWindow).__rapidBlobs!);
    assert.equal(blobsBeforeClose.created.length, 1, 'aborted earlier slides never created stale blob URLs');

    await rapid.tab.keyboard.press('Escape');
    await rapidDialog.waitFor({ state: 'detached', timeout: 5_000 });
    const blobsAfterClose: PresentBlobTracker = await rapid.tab.evaluate(() => (window as PresentTestWindow).__rapidBlobs!);
    assert.equal(blobsAfterClose.created.every((u) => blobsAfterClose.revoked.includes(u)), true, 'all created blobs revoked on close');
    assert.deepEqual(rapid.errors, []);
    await rapid.tab.close();

    // Session replacement in storage while the protected image fetch is in flight blocks display and creates zero blob URLs.
    let resolveSessionImg!: (reply: Reply | null) => void;
    let sessionImgRequested = false;
    let sessionPresentActive = false;

    const sessionDoc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Session check' }] },
        { type: 'image', attrs: { fileId: 'f-session', alt: 'Private chart alt' } },
      ],
    };

    const sess = await open(browser, 1280, {
      document: { live: false, title: 'Session deck', content_json: sessionDoc },
      capabilities: { import_export_enabled: false },
      file: () => {
        if (!sessionPresentActive) return { status: 200, bytes: PNG };
        sessionImgRequested = true;
        return new Promise<Reply | null>((resolve) => { resolveSessionImg = resolve; });
      },
      ready: 'Session check',
    });

    await sess.tab.waitForFunction(
      () => document.querySelectorAll('.ProseMirror [data-document-image] img[src^="blob:"]').length === 1,
      undefined,
      { timeout: 5_000 },
    );
    await sess.tab.evaluate(() => {
      const created: string[] = [];
      const revoked: string[] = [];
      const origCreate = URL.createObjectURL.bind(URL);
      const origRevoke = URL.revokeObjectURL.bind(URL);
      const win = window as PresentTestWindow;
      win.__sessionBlobs = { created, revoked };
      URL.createObjectURL = (obj: Blob | MediaSource) => {
        const url = origCreate(obj);
        created.push(url);
        return url;
      };
      URL.revokeObjectURL = (url: string) => {
        revoked.push(url);
        origRevoke(url);
      };
    });

    sessionPresentActive = true;
    await sess.tab.getByRole('button', { name: 'More actions' }).click();
    await sess.tab.getByRole('menuitem', { name: 'Present' }).click();
    const sessDialog = sess.tab.getByRole('dialog', { name: 'Presentation' });
    await sessDialog.waitFor({ timeout: 5_000 });
    await eventually(() => sessionImgRequested, 'session image fetch started', 3_000);

    await sess.tab.evaluate((nextToken: string) => {
      localStorage.setItem('deft-access-token', nextToken);
    }, token({ id: 'other-user', org_id: 'org', sid: 'other-session', jti: 'v2' }));

    resolveSessionImg({ status: 200, bytes: PNG_800X600 });
    await sessDialog.getByText('Image not available').waitFor({ timeout: 5_000 });
    assert.equal(await sessDialog.locator('img').count(), 0, 'image never renders after session changed while loading');
    const sessBlobs: PresentBlobTracker = await sess.tab.evaluate(() => (window as PresentTestWindow).__sessionBlobs!);
    assert.equal(sessBlobs.created.length, 0, 'no blob URL created when session changed while loading');
    assert.equal(((await sessDialog.textContent()) ?? '').includes('Private chart alt'), false, 'no alt leakage on session change');
    assert.deepEqual(sess.errors, []);
    await sess.tab.close();

    // Already-displayed blob URLs revoke immediately across cross-tab StorageEvent, same-window session scope/role change, and same-window storage replacement on focus.
    const revocationScenarios = [
      {
        label: 'cross-tab StorageEvent',
        trigger: async (tab: Awaited<ReturnType<typeof open>>['tab']) => {
          const next = token({ id: 'other-user', org_id: 'org', sid: 'cross-tab-session', jti: 'v3' });
          await tab.evaluate((nextToken: string) => {
            localStorage.setItem('deft-access-token', nextToken);
            window.dispatchEvent(new StorageEvent('storage', {
              key: 'deft-access-token',
              newValue: nextToken,
              storageArea: localStorage,
            }));
          }, next);
        },
      },
      {
        label: 'same-window session scope replacement',
        trigger: async (tab: Awaited<ReturnType<typeof open>>['tab']) => {
          await tab.evaluate(() => {
            (window as PresentTestWindow).__deftSetSessionScope?.('org:other-user:same-window-scope:2');
          });
        },
      },
      {
        label: 'same-window session role replacement',
        trigger: async (tab: Awaited<ReturnType<typeof open>>['tab']) => {
          await tab.evaluate(() => {
            (window as PresentTestWindow).__deftSetSessionRole?.('guest');
          });
        },
      },
      {
        label: 'same-window storage replacement on focus',
        trigger: async (tab: Awaited<ReturnType<typeof open>>['tab']) => {
          const next = token({ id: 'other-user', org_id: 'org', sid: 'focus-session', jti: 'v4' });
          await tab.evaluate((nextToken: string) => {
            localStorage.setItem('deft-access-token', nextToken);
            window.dispatchEvent(new Event('focus'));
          }, next);
        },
      },
      {
        label: 'same-window storage replacement on visibilitychange',
        trigger: async (tab: Awaited<ReturnType<typeof open>>['tab']) => {
          const next = token({ id: 'other-user', org_id: 'org', sid: 'visibility-session', jti: 'v5' });
          await tab.evaluate((nextToken: string) => {
            localStorage.setItem('deft-access-token', nextToken);
            document.dispatchEvent(new Event('visibilitychange'));
          }, next);
        },
      },
    ] as const;

    for (const scenario of revocationScenarios) {
      const live = await open(browser, 1280, {
        document: { live: false, title: 'Displayed blob deck', content_json: sessionDoc },
        capabilities: { import_export_enabled: false },
        file: () => ({ status: 200, bytes: PNG_800X600 }),
        ready: 'Session check',
      });
      await live.tab.waitForFunction(
        () => document.querySelectorAll('.ProseMirror [data-document-image] img[src^="blob:"]').length === 1,
        undefined,
        { timeout: 5_000 },
      );
      await live.tab.evaluate(() => {
        const created: string[] = [];
        const revoked: string[] = [];
        const origCreate = URL.createObjectURL.bind(URL);
        const origRevoke = URL.revokeObjectURL.bind(URL);
        const win = window as PresentTestWindow;
        win.__sessionBlobs = { created, revoked };
        URL.createObjectURL = (obj: Blob | MediaSource) => {
          const url = origCreate(obj);
          created.push(url);
          return url;
        };
        URL.revokeObjectURL = (url: string) => {
          revoked.push(url);
          origRevoke(url);
        };
      });

      await live.tab.getByRole('button', { name: 'More actions' }).click();
      await live.tab.getByRole('menuitem', { name: 'Present' }).click();
      const liveDialog = live.tab.getByRole('dialog', { name: 'Presentation' });
      const liveImg = liveDialog.locator('img[alt="Private chart alt"]');
      await liveImg.waitFor({ timeout: 5_000 });
      await live.tab.waitForFunction(() => {
        const img = document.querySelector<HTMLImageElement>('dialog img[alt="Private chart alt"]');
        return Boolean(img && img.src.startsWith('blob:') && img.complete && img.naturalWidth === 800);
      }, undefined, { timeout: 5_000 });
      const displayedBlobUrl = await liveImg.getAttribute('src');
      assert.ok(displayedBlobUrl?.startsWith('blob:'), `${scenario.label}: displayed blob URL captured`);

      await scenario.trigger(live.tab);

      await liveDialog.getByText('Image not available').waitFor({ timeout: 5_000 });
      assert.equal(await liveDialog.locator('img').count(), 0, `${scenario.label}: displayed img removed immediately`);
      const after: PresentBlobTracker = await live.tab.evaluate(() => (window as PresentTestWindow).__sessionBlobs!);
      assert.equal(after.revoked.includes(displayedBlobUrl!), true, `${scenario.label}: already-displayed blob URL revoked immediately`);
      assert.deepEqual(live.errors, [], `${scenario.label}: zero page errors`);
      await live.tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('mounted: Present renders bounded tables with merged spans, ordered cell parts, checklists, explicit header associations, multiline cell code, cell images, keyboard scroll, and collapsed closed fold-outs cleanly on desktop and phone', { timeout: 45_000 }, async () => {
  const browser = await launch();
  const oversizedRows = Array.from({ length: 22 }, (_, r) => ({
    type: 'tableRow',
    content: Array.from({ length: 12 }, (_, c) => ({
      type: r === 0 ? 'tableHeader' : 'tableCell',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: `R${r}C${c}_wide_metric_column_value` }] }],
    })),
  }));
  const richDoc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Release status' }] },
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', attrs: { colspan: 2 }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Release metrics' }] }] },
              { type: 'tableHeader', attrs: { rowspan: 2 }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Owner' }] }] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Target' }] }] },
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Preview' }] }] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              {
                type: 'tableCell',
                content: [
                  { type: 'paragraph', content: [{ type: 'text', text: 'Step one' }] },
                  {
                    type: 'taskList',
                    content: [
                      { type: 'taskItem', attrs: { checked: true }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Tests green' }] }] },
                      { type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Final signoff' }] }] },
                    ],
                  },
                ],
              },
              {
                type: 'tableCell',
                content: [
                  { type: 'paragraph', content: [{ type: 'text', text: 'Before visual' }] },
                  { type: 'image', attrs: { fileId: 'f-cell', alt: 'Cell thumbnail' } },
                  { type: 'paragraph', content: [{ type: 'text', text: 'After visual' }] },
                ],
              },
              {
                type: 'tableCell',
                content: [{ type: 'paragraph', content: [{ type: 'nativeMention', attrs: { kind: 'person', id: 'u-ana' } }] }],
              },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', attrs: { colspan: 3 }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Phase 2 rollout' }] }] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Canary' }] }] },
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '10%' }] }] },
              {
                type: 'tableCell',
                content: [
                  {
                    type: 'paragraph',
                    content: [
                      { type: 'text', text: 'On track (' },
                      { type: 'text', text: 'pnpm test', marks: [{ type: 'code' }] },
                      { type: 'text', text: ')' },
                    ],
                  },
                  {
                    type: 'codeBlock',
                    content: [{ type: 'text', text: '  if (canary) {\n    promote();\n  }' }],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: 'details',
        attrs: { open: false },
        content: [
          { type: 'detailsSummary', content: [{ type: 'text', text: 'Rollout checklist' }] },
          {
            type: 'detailsContent',
            content: [
              {
                type: 'paragraph',
                content: [
                  { type: 'text', text: 'Verify canary metrics with ' },
                  { type: 'nativeMention', attrs: { kind: 'task', id: 'task-1' } },
                ],
              },
              { type: 'image', attrs: { src: 'https://closed-toggle.example/tracker.png', alt: 'Closed tracker alt' } },
              { type: 'image', attrs: { fileId: 'f-closed-auth', alt: 'Closed auth visual' } },
            ],
          },
        ],
      },
      {
        type: 'details',
        attrs: { open: true },
        content: [
          { type: 'detailsSummary', content: [{ type: 'text', text: 'Open notes' }] },
          {
            type: 'detailsContent',
            content: [
              { type: 'image', attrs: { src: 'https://open-toggle.example/chart.png', alt: 'Open toggle chart' } },
            ],
          },
        ],
      },
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Large table slide' }] },
      { type: 'table', content: oversizedRows },
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Final summary' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'All checks complete.' }] },
    ],
  };

  const resolveMentions = (body: unknown): Reply => {
    const refs = Array.isArray((body as { refs?: unknown[] } | null)?.refs)
      ? (body as { refs: Array<{ resource_type: string; resource_id: string }> }).refs
      : [];
    const items = refs.map((ref) => {
      const key = `${ref.resource_type}:${ref.resource_id}`;
      if (key === 'person:u-ana') return { ref, state: 'available', label: 'Ana Rao', group: 'People' };
      if (key === 'task:task-1') return { ref, state: 'available', label: 'Ship canary', group: 'Tasks', href: '/tasks/task-1' };
      return { ref, state: 'unavailable' };
    });
    return { status: 200, body: { items } };
  };

  try {
    for (const width of [1280, 390]) {
      const fileCalls: string[] = [];
      const { tab, errors, externalRequests } = await open(browser, width, {
        ...(width === 390 ? { height: 844, touch: true, mobile: true } : {}),
        document: { live: false, title: 'Rich deck', content_json: richDoc },
        capabilities: { import_export_enabled: false },
        file: (id) => {
          fileCalls.push(id);
          return { status: 200, bytes: PNG_800X600 };
        },
        external: (url) => (
          url.href === 'https://open-toggle.example/chart.png'
            ? { status: 200, bytes: PNG_800X600 }
            : null
        ),
        resolveMentions,
        ready: 'Rollout checklist',
      });
      await ensureNameGuard(tab);
      await tab.waitForFunction(() => (
        document.querySelectorAll('.ProseMirror [data-document-image] img[src^="blob:"]').length > 0
        && document.querySelectorAll('.ProseMirror [data-document-image] [role="status"]').length === 0
      ), undefined, { timeout: 5_000 });
      const fileStart = fileCalls.length;

      await tab.getByRole('button', { name: 'More actions' }).click();
      if (width === 390) {
        await tab.getByRole('dialog', { name: 'Document actions' }).getByRole('menuitem', { name: 'Present' }).click();
      } else {
        await tab.getByRole('menuitem', { name: 'Present' }).click();
      }
      const dialog = tab.getByRole('dialog', { name: 'Presentation' });
      await dialog.waitFor({ timeout: 5_000 });

      assert.equal((await dialog.getByRole('status').textContent())?.trim(), 'Slide 1 of 3: Release status');
      await dialog.getByRole('columnheader', { name: 'Release metrics' }).waitFor({ timeout: 3_000 });
      await dialog.getByRole('columnheader', { name: 'Owner' }).waitFor({ timeout: 3_000 });
      await dialog.getByRole('columnheader', { name: 'Target' }).waitFor({ timeout: 3_000 });
      await dialog.getByText('Step one').waitFor({ timeout: 3_000 });
      await dialog.getByText('Tests green').waitFor({ timeout: 3_000 });
      await dialog.getByText('Final signoff').waitFor({ timeout: 3_000 });
      await dialog.getByText('@Ana Rao').waitFor({ timeout: 3_000 });
      await dialog.getByText('Rollout checklist').waitFor({ timeout: 3_000 });
      await dialog.getByText('Open notes').waitFor({ timeout: 3_000 });

      await dialog.locator('table img[alt="Cell thumbnail"]').waitFor({ timeout: 5_000 });
      await tab.waitForFunction(() => {
        const img = document.querySelector<HTMLImageElement>('dialog table img[alt="Cell thumbnail"]');
        return Boolean(img && img.src.startsWith('blob:') && img.complete && img.naturalWidth === 800);
      }, undefined, { timeout: 5_000 });

      // Verify colspan/rowspan attributes, explicit id/headers associations with zero orphan colgroup/rowgroup scopes, multiline cell code, cell part order, and checklist checked state.
      const spanTableInfo = await dialog.locator('table').evaluate((table: HTMLTableElement) => {
        const headRows = Array.from(table.querySelectorAll('thead tr'));
        const bodyRows = Array.from(table.querySelectorAll('tbody tr'));
        const allCells = Array.from(table.querySelectorAll('th, td'));
        const thCells = Array.from(table.querySelectorAll('th'));
        const orphanGroupScopes = table.querySelectorAll('[scope="colgroup"], [scope="rowgroup"]').length;
        const thScopes = thCells.map((el) => el.getAttribute('scope'));
        const thIds = thCells.map((el) => el.getAttribute('id') ?? '');
        const uniqueThIdCount = new Set(thIds).size;
        const everyThIdValid = thIds.every((id) => /^slide-table-[a-zA-Z0-9_-]+-h-\d+-\d+$/.test(id));
        const resolveHeaders = (cell: Element | undefined) => {
          const raw = cell?.getAttribute('headers')?.trim();
          if (!raw) return { missing: [] as string[], selfRef: false, labels: [] as string[] };
          const ids = raw.split(/\s+/);
          const missing: string[] = [];
          const labels: string[] = [];
          let selfRef = false;
          for (const id of ids) {
            if (cell?.id && id === cell.id) selfRef = true;
            const target = document.getElementById(id);
            if (!target || target.tagName !== 'TH' || !table.contains(target)) {
              missing.push(id);
            } else {
              labels.push(target.textContent?.trim() ?? '');
            }
          }
          return { missing, selfRef, labels };
        };
        const invalidHeaderRefs = allCells.flatMap((cell) => {
          const res = resolveHeaders(cell);
          return [...res.missing, ...(res.selfRef ? ['self-ref'] : [])];
        });
        const metricsTh = headRows[0]?.children[0] as HTMLTableCellElement | undefined;
        const ownerTh = headRows[0]?.children[1] as HTMLTableCellElement | undefined;
        const targetTh = headRows[1]?.children[0] as HTMLTableCellElement | undefined;
        const previewTh = headRows[1]?.children[1] as HTMLTableCellElement | undefined;
        const checklistCell = bodyRows[0]?.children[0] as HTMLTableCellElement | undefined;
        const orderedCell = bodyRows[0]?.children[1] as HTMLTableCellElement | undefined;
        const ownerCell = bodyRows[0]?.children[2] as HTMLTableCellElement | undefined;
        const phase2Th = bodyRows[1]?.children[0] as HTMLTableCellElement | undefined;
        const canaryTh = bodyRows[2]?.children[0] as HTMLTableCellElement | undefined;
        const pctCell = bodyRows[2]?.children[1] as HTMLTableCellElement | undefined;
        const codeCell = bodyRows[2]?.children[2] as HTMLTableCellElement | undefined;
        const preEl = codeCell?.querySelector('pre');
        const checklistItems = Array.from(checklistCell?.querySelectorAll('li') ?? []).map((li) => li.textContent?.trim() ?? '');
        const orderedChildren = Array.from(orderedCell?.firstElementChild?.children ?? []).map((el) => (
          el.tagName === 'IMG' ? 'IMG' : (el.textContent?.trim() ?? '')
        ));
        return {
          headRowCount: headRows.length,
          headRow0CellCount: headRows[0]?.children.length ?? 0,
          headRow1CellCount: headRows[1]?.children.length ?? 0,
          bodyRowCount: bodyRows.length,
          bodyRow0CellCount: bodyRows[0]?.children.length ?? 0,
          metricsColSpan: metricsTh?.colSpan ?? 0,
          ownerRowSpan: ownerTh?.rowSpan ?? 0,
          orphanGroupScopes,
          thScopes,
          uniqueThIdCount,
          thCount: thCells.length,
          everyThIdValid,
          invalidHeaderRefs,
          resolvedHeaders: {
            metrics: resolveHeaders(metricsTh).labels,
            owner: resolveHeaders(ownerTh).labels,
            target: resolveHeaders(targetTh).labels,
            preview: resolveHeaders(previewTh).labels,
            checklist: resolveHeaders(checklistCell).labels,
            ordered: resolveHeaders(orderedCell).labels,
            ownerCell: resolveHeaders(ownerCell).labels,
            phase2: resolveHeaders(phase2Th).labels,
            canary: resolveHeaders(canaryTh).labels,
            pct: resolveHeaders(pctCell).labels,
            codeCell: resolveHeaders(codeCell).labels,
          },
          preCodeText: preEl?.querySelector('code')?.textContent ?? null,
          preWhiteSpace: preEl ? getComputedStyle(preEl).whiteSpace : null,
          inlineCodeText: codeCell?.querySelector('div > code')?.textContent ?? null,
          checklistItems,
          orderedChildren,
        };
      });
      assert.deepEqual(spanTableInfo, {
        headRowCount: 2,
        headRow0CellCount: 2,
        headRow1CellCount: 2,
        bodyRowCount: 3,
        bodyRow0CellCount: 3,
        metricsColSpan: 2,
        ownerRowSpan: 2,
        orphanGroupScopes: 0,
        thScopes: [null, null, null, null, null, null],
        uniqueThIdCount: 6,
        thCount: 6,
        everyThIdValid: true,
        invalidHeaderRefs: [],
        resolvedHeaders: {
          metrics: [],
          owner: [],
          target: ['Release metrics'],
          preview: ['Release metrics'],
          checklist: ['Release metrics', 'Target'],
          ordered: ['Release metrics', 'Preview'],
          ownerCell: ['Owner'],
          phase2: [],
          canary: ['Release metrics', 'Target', 'Phase 2 rollout'],
          pct: ['Release metrics', 'Preview', 'Phase 2 rollout', 'Canary'],
          codeCell: ['Owner', 'Phase 2 rollout', 'Canary'],
        },
        preCodeText: '  if (canary) {\n    promote();\n  }',
        preWhiteSpace: 'pre-wrap',
        inlineCodeText: 'pnpm test',
        checklistItems: ['\u2611Checked: Tests green', '\u2610Unchecked: Final signoff'],
        orderedChildren: ['Before visual', 'IMG', 'After visual'],
      }, `${width}: table preserves spans, explicit header associations, multiline cell code, checklist checked states, and text -> image -> text order`);

      // Closed fold-out stays collapsed (▸ + title only, zero inner content or fetches); open fold-out loads external https image.
      await dialog.locator('img[alt="Open toggle chart"]').waitFor({ timeout: 5_000 });
      await tab.waitForFunction(() => {
        const img = document.querySelector<HTMLImageElement>('dialog img[alt="Open toggle chart"]');
        return Boolean(img && img.complete && img.naturalWidth === 800);
      }, undefined, { timeout: 5_000 });
      const slide1Toggles = await dialog.locator('section').evaluate((section: HTMLElement) => (
        Array.from(section.querySelectorAll('p'))
          .filter((p) => {
            const first = p.firstElementChild;
            return first?.getAttribute('aria-hidden') === 'true' && (first.textContent === '\u25B8' || first.textContent === '\u25BE');
          })
          .map((p) => ({
            marker: p.firstElementChild?.textContent ?? '',
            title: p.children[1]?.textContent?.trim() ?? '',
            hasBody: p.nextElementSibling !== null,
          }))
      ));
      assert.deepEqual(slide1Toggles, [
        { marker: '\u25B8', title: 'Rollout checklist', hasBody: false },
        { marker: '\u25BE', title: 'Open notes', hasBody: true },
      ], `${width}: closed fold-out stays collapsed with ▸ and open fold-out expands with ▾`);
      const slide1Alts = await dialog.evaluate((dlg: HTMLElement) => Array.from(dlg.querySelectorAll('img')).map((img) => img.getAttribute('alt') ?? ''));
      assert.deepEqual(slide1Alts, ['Cell thumbnail', 'Open toggle chart'], `${width}: only open and table images render on Slide 1`);
      const presentFileCalls = fileCalls.slice(fileStart);
      assert.equal(presentFileCalls.includes('f-cell'), true, `${width}: visible table cell fileId fetched`);
      assert.equal(presentFileCalls.includes('f-closed-auth'), false, `${width}: closed fold-out fileId never fetched`);
      assert.equal(externalRequests.some((r) => new URL(r.url).hostname === 'closed-toggle.example'), false, `${width}: closed fold-out never contacts external server`);
      assert.equal(externalRequests.some((r) => r.url === 'https://open-toggle.example/chart.png'), true, `${width}: open fold-out loads external https image`);
      const slide1Text = (await dialog.textContent()) ?? '';
      for (const forbidden of ['Verify canary metrics with', 'Ship canary', 'Closed tracker alt', 'Closed auth visual']) {
        assert.equal(slide1Text.includes(forbidden), false, `${width}: closed fold-out must not leak ${forbidden}`);
      }

      // Stage remains inert (no links or buttons inside stage).
      assert.equal(await dialog.locator('section a, section button').count(), 0, `${width}: slide body is inert`);

      // Navigate to Slide 2: bounded 20x10 wide table + truncation note + keyboard table scroll.
      await tab.keyboard.press('Space');
      await dialog.getByText('2 / 3').waitFor({ timeout: 2_000 });
      await dialog.getByText('Part of this table is hidden to fit the slide. Exit to view the full table.').waitFor({ timeout: 2_000 });
      const tableShape = await dialog.locator('table').evaluate((table: HTMLTableElement) => {
        const ths = Array.from(table.querySelectorAll('th'));
        return {
          rows: table.querySelectorAll('tr').length,
          cols: table.querySelector('tr')?.children.length ?? 0,
          orphanGroupScopes: table.querySelectorAll('[scope="colgroup"], [scope="rowgroup"]').length,
          allSimpleColScopes: ths.length === 10 && ths.every((th) => th.getAttribute('scope') === 'col' && !th.hasAttribute('id') && !th.hasAttribute('headers')),
        };
      });
      assert.deepEqual(tableShape, { rows: 20, cols: 10, orphanGroupScopes: 0, allSimpleColScopes: true }, `${width}: oversized simple table bounded to 20x10 with simple col scopes`);
      const scroller = dialog.locator('[data-slide-table-scroll]');
      assert.equal(await scroller.getAttribute('role'), 'region');
      assert.equal(await scroller.getAttribute('aria-label'), 'Table');
      assert.equal(await scroller.getAttribute('tabindex'), '0');
      const scrollerMetrics = await scroller.evaluate((el: HTMLElement) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollLeft: el.scrollLeft,
      }));
      assert.ok(scrollerMetrics.scrollWidth > scrollerMetrics.clientWidth, `${width}: wide table overflows its scroll region`);

      await scroller.focus();
      await tab.keyboard.press('ArrowRight');
      await tab.keyboard.press('ArrowRight');
      await eventually(
        async () => (await scroller.evaluate((el: HTMLElement) => el.scrollLeft)) > 0,
        `${width}: ArrowRight horizontally scrolled the focused overflowing table`,
        3_000,
      );
      assert.equal(await dialog.getByText('2 / 3').count(), 1, `${width}: ArrowRight in overflowing table did not change slide`);
      await eventually(
        async () => {
          const first = await scroller.evaluate((el: HTMLElement) => el.scrollLeft);
          await tab.waitForTimeout(80);
          const second = await scroller.evaluate((el: HTMLElement) => el.scrollLeft);
          return second > 0 && second === first;
        },
        `${width}: horizontal scroll settled`,
        3_000,
      );
      const scrolledRight = await scroller.evaluate((el: HTMLElement) => el.scrollLeft);
      await tab.keyboard.press('ArrowLeft');
      await tab.keyboard.press('ArrowLeft');
      await eventually(
        async () => (await scroller.evaluate((el: HTMLElement) => el.scrollLeft)) < scrolledRight,
        `${width}: ArrowLeft scrolled the focused overflowing table back left`,
        3_000,
      );
      assert.equal(await dialog.getByText('2 / 3').count(), 1, `${width}: ArrowLeft in overflowing table did not change slide`);

      await tab.keyboard.press('PageDown');
      await dialog.getByText('3 / 3').waitFor({ timeout: 2_000 });
      await tab.keyboard.press('PageUp');
      await dialog.getByText('2 / 3').waitFor({ timeout: 2_000 });

      const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `${width}: zero sideways overflow (${overflow}px)`);

      await tab.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached', timeout: 5_000 });
      assert.deepEqual(errors, [], `${width}: zero page errors`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('mounted: Present keeps closed and untitled fold-outs collapsed on slides and inside table cells while rendering open fold-out content on desktop and phone', { timeout: 45_000 }, async () => {
  const browser = await launch();
  const closedBody = (prefix: string) => ({
    type: 'detailsContent',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: `${prefix} hidden text` }] },
      { type: 'image', attrs: { fileId: `f-${prefix}`, alt: `${prefix} file alt` } },
      { type: 'image', attrs: { src: `https://${prefix}.example/pic.png`, alt: `${prefix} ext alt` } },
      {
        type: 'table',
        content: [{
          type: 'tableRow',
          content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: `${prefix} inner table` }] }] }],
        }],
      },
      {
        type: 'details',
        attrs: { open: true },
        content: [
          { type: 'detailsSummary', content: [{ type: 'text', text: `${prefix} nested open title` }] },
          {
            type: 'detailsContent',
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: `${prefix} nested open text` }] },
              { type: 'image', attrs: { fileId: `f-${prefix}-nested`, alt: `${prefix} nested file alt` } },
              { type: 'image', attrs: { src: `https://${prefix}-nested.example/pic.png`, alt: `${prefix} nested ext alt` } },
            ],
          },
        ],
      },
    ],
  });

  const foldoutDoc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Slide fold-outs' }] },
      {
        type: 'details',
        attrs: { open: false },
        content: [
          { type: 'detailsSummary', content: [{ type: 'text', text: 'Closed speaker notes' }] },
          closedBody('closed-slide'),
        ],
      },
      {
        type: 'details',
        content: [
          { type: 'detailsSummary', content: [{ type: 'text', text: 'Default closed notes' }] },
          closedBody('default-closed-slide'),
        ],
      },
      {
        type: 'details',
        attrs: { open: false },
        content: [
          { type: 'detailsSummary', content: [{ type: 'text', text: '   ' }] },
          closedBody('untitled-empty-slide'),
        ],
      },
      {
        type: 'details',
        content: [
          closedBody('untitled-missing-slide'),
        ],
      },
      {
        type: 'details',
        attrs: { open: true },
        content: [
          { type: 'detailsSummary', content: [{ type: 'text', text: 'Open rollout brief' }] },
          {
            type: 'detailsContent',
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'Visible open brief text' }] },
              { type: 'image', attrs: { fileId: 'f-open-slide', alt: 'Open slide diagram' } },
              { type: 'image', attrs: { src: 'https://open-slide.example/chart.png', alt: 'Open slide chart' } },
              {
                type: 'table',
                content: [{
                  type: 'tableRow',
                  content: [
                    { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Open metric' }] }] },
                    { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '99.9%' }] }] },
                  ],
                }],
              },
              {
                type: 'details',
                attrs: { open: false },
                content: [
                  { type: 'detailsSummary', content: [{ type: 'text', text: 'Nested closed backup' }] },
                  closedBody('nested-closed-slide'),
                ],
              },
            ],
          },
        ],
      },
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Table cell fold-outs' }] },
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Case' }] }] },
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Details' }] }] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Closed' }] }] },
              {
                type: 'tableCell',
                content: [
                  {
                    type: 'details',
                    attrs: { open: false },
                    content: [
                      { type: 'detailsSummary', content: [{ type: 'text', text: 'Cell closed notes' }] },
                      closedBody('cell-closed'),
                    ],
                  },
                  {
                    type: 'details',
                    content: [
                      { type: 'detailsSummary', content: [{ type: 'text', text: 'Cell default closed' }] },
                      closedBody('cell-default-closed'),
                    ],
                  },
                ],
              },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Untitled' }] }] },
              {
                type: 'tableCell',
                content: [
                  {
                    type: 'details',
                    attrs: { open: false },
                    content: [
                      { type: 'detailsSummary', content: [{ type: 'text', text: '   ' }] },
                      closedBody('cell-untitled-empty'),
                    ],
                  },
                  {
                    type: 'details',
                    content: [
                      closedBody('cell-untitled-missing'),
                    ],
                  },
                ],
              },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Open' }] }] },
              {
                type: 'tableCell',
                content: [{
                  type: 'details',
                  attrs: { open: true },
                  content: [
                    { type: 'detailsSummary', content: [{ type: 'text', text: 'Cell open checklist' }] },
                    {
                      type: 'detailsContent',
                      content: [
                        { type: 'paragraph', content: [{ type: 'text', text: 'Visible cell open text' }] },
                        { type: 'image', attrs: { fileId: 'f-cell-open', alt: 'Cell open diagram' } },
                        { type: 'image', attrs: { src: 'https://cell-open.example/icon.png', alt: 'Cell open icon' } },
                        {
                          type: 'details',
                          attrs: { open: false },
                          content: [
                            { type: 'detailsSummary', content: [{ type: 'text', text: 'Cell nested closed' }] },
                            closedBody('cell-nested-closed'),
                          ],
                        },
                      ],
                    },
                  ],
                }],
              },
            ],
          },
        ],
      },
    ],
  };

  const closedPrefixes = [
    'closed-slide',
    'default-closed-slide',
    'untitled-empty-slide',
    'untitled-missing-slide',
    'nested-closed-slide',
    'cell-closed',
    'cell-default-closed',
    'cell-untitled-empty',
    'cell-untitled-missing',
    'cell-nested-closed',
  ] as const;

  const forbiddenHosts = new Set<string>(
    closedPrefixes.flatMap((prefix) => [`${prefix}.example`, `${prefix}-nested.example`]),
  );
  const forbiddenFileIds = new Set<string>(
    closedPrefixes.flatMap((prefix) => [`f-${prefix}`, `f-${prefix}-nested`]),
  );

  try {
    for (const width of [1280, 390]) {
      const fileCalls: string[] = [];
      const { tab, errors, externalRequests } = await open(browser, width, {
        ...(width === 390 ? { height: 844, touch: true, mobile: true } : {}),
        document: { live: false, title: 'Fold-out deck', content_json: foldoutDoc },
        capabilities: { import_export_enabled: false },
        file: (id) => {
          fileCalls.push(id);
          return { status: 200, bytes: PNG_800X600 };
        },
        external: (url) => {
          if (url.href === 'https://open-slide.example/chart.png') return { status: 200, bytes: PNG_800X600 };
          if (url.href === 'https://cell-open.example/icon.png') return { status: 200, bytes: PNG_800X600 };
          return null;
        },
        ready: 'Open rollout brief',
      });
      await ensureNameGuard(tab);
      await tab.waitForFunction(() => (
        document.querySelectorAll('.ProseMirror [data-document-image] img[src^="blob:"]').length > 0
        && document.querySelectorAll('.ProseMirror [data-document-image] [role="status"]').length === 0
      ), undefined, { timeout: 5_000 });
      const fileStart = fileCalls.length;

      await tab.getByRole('button', { name: 'More actions' }).click();
      if (width === 390) {
        await tab.getByRole('dialog', { name: 'Document actions' }).getByRole('menuitem', { name: 'Present' }).click();
      } else {
        await tab.getByRole('menuitem', { name: 'Present' }).click();
      }
      const dialog = tab.getByRole('dialog', { name: 'Presentation' });
      await dialog.waitFor({ timeout: 5_000 });

      const checkFoldOut = async (label: string, state: RegExp) => {
        const summary = dialog.getByText(label, { exact: true }).locator('..');
        assert.match(await summary.ariaSnapshot(), state);
      };
      // Slide 1: closed, default-closed, untitled-closed, and open fold-out with nested closed fold-out.
      await dialog.getByText('Visible open brief text').waitFor({ timeout: 3_000 });
      await dialog.getByText('99.9%').waitFor({ timeout: 3_000 });
      await dialog.locator('img[alt="Open slide diagram"]').waitFor({ timeout: 5_000 });
      await dialog.locator('img[alt="Open slide chart"]').waitFor({ timeout: 5_000 });
      await tab.waitForFunction(() => {
        const fileImg = document.querySelector<HTMLImageElement>('dialog img[alt="Open slide diagram"]');
        const extImg = document.querySelector<HTMLImageElement>('dialog img[alt="Open slide chart"]');
        return Boolean(
          fileImg && fileImg.src.startsWith('blob:') && fileImg.complete && fileImg.naturalWidth === 800
          && extImg && extImg.complete && extImg.naturalWidth === 800,
        );
      }, undefined, { timeout: 5_000 });

      const slide1Toggles = await dialog.locator('section').evaluate((section: HTMLElement) => (
        Array.from(section.querySelectorAll('p'))
          .filter((p) => {
            const first = p.firstElementChild;
            return first?.getAttribute('aria-hidden') === 'true' && (first.textContent === '\u25B8' || first.textContent === '\u25BE');
          })
          .map((p) => ({
            marker: p.firstElementChild?.textContent ?? '',
            title: p.children[1]?.textContent?.trim() ?? '',
            hasBody: p.nextElementSibling !== null,
          }))
      ));
      assert.deepEqual(slide1Toggles, [
        { marker: '\u25B8', title: 'Closed speaker notes', hasBody: false },
        { marker: '\u25B8', title: 'Default closed notes', hasBody: false },
        { marker: '\u25B8', title: 'Closed section', hasBody: false },
        { marker: '\u25B8', title: 'Closed section', hasBody: false },
        { marker: '\u25BE', title: 'Open rollout brief', hasBody: true },
        { marker: '\u25B8', title: 'Nested closed backup', hasBody: false },
      ], `${width}: Slide 1 renders closed toggles with ▸ only and open toggle with ▾ + nested closed toggle`);

      await checkFoldOut('Open rollout brief', /Expanded/);
      await checkFoldOut('Nested closed backup', /Collapsed/);
      const slide1Alts = await dialog.evaluate((dlg: HTMLElement) => Array.from(dlg.querySelectorAll('img')).map((img) => img.getAttribute('alt') ?? ''));
      assert.deepEqual(slide1Alts, ['Open slide diagram', 'Open slide chart'], `${width}: Slide 1 renders only open fold-out images`);

      const slide1Text = (await dialog.textContent()) ?? '';
      for (const prefix of closedPrefixes) {
        for (const forbidden of [
          `${prefix} hidden text`,
          `${prefix} file alt`,
          `${prefix} ext alt`,
          `${prefix} inner table`,
          `${prefix} nested open title`,
          `${prefix} nested open text`,
        ]) {
          assert.equal(slide1Text.includes(forbidden), false, `${width}: Slide 1 must not leak ${forbidden}`);
        }
      }

      // Slide 2: table cells containing closed, default-closed, untitled-closed, and open fold-out with nested closed fold-out.
      await tab.keyboard.press('ArrowRight');
      await dialog.getByText('2 / 2').waitFor({ timeout: 2_000 });
      await dialog.getByText('Visible cell open text').waitFor({ timeout: 3_000 });
      await dialog.locator('table img[alt="Cell open diagram"]').waitFor({ timeout: 5_000 });
      await dialog.locator('table img[alt="Cell open icon"]').waitFor({ timeout: 5_000 });
      await tab.waitForFunction(() => {
        const fileImg = document.querySelector<HTMLImageElement>('dialog table img[alt="Cell open diagram"]');
        const extImg = document.querySelector<HTMLImageElement>('dialog table img[alt="Cell open icon"]');
        return Boolean(
          fileImg && fileImg.src.startsWith('blob:') && fileImg.complete && fileImg.naturalWidth === 800
          && extImg && extImg.complete && extImg.naturalWidth === 800,
        );
      }, undefined, { timeout: 5_000 });

      await checkFoldOut('Cell open checklist', /Expanded/);
      await checkFoldOut('Cell nested closed', /Collapsed/);
      const tableToggles = await dialog.locator('table').evaluate((table: HTMLTableElement) => (
        Array.from(table.querySelectorAll('div'))
          .filter((div) => {
            const first = div.firstElementChild;
            return first?.tagName === 'SPAN' && first.getAttribute('aria-hidden') === 'true' && (first.textContent === '\u25B8' || first.textContent === '\u25BE');
          })
          .map((div) => ({
            marker: div.firstElementChild?.textContent ?? '',
            title: div.children[1]?.textContent?.trim() ?? '',
            hasBody: div.nextElementSibling !== null,
          }))
      ));
      assert.deepEqual(tableToggles, [
        { marker: '\u25B8', title: 'Cell closed notes', hasBody: false },
        { marker: '\u25B8', title: 'Cell default closed', hasBody: false },
        { marker: '\u25B8', title: 'Closed section', hasBody: false },
        { marker: '\u25B8', title: 'Closed section', hasBody: false },
        { marker: '\u25BE', title: 'Cell open checklist', hasBody: true },
        { marker: '\u25B8', title: 'Cell nested closed', hasBody: false },
      ], `${width}: Slide 2 table cells render closed/untitled toggles with ▸ only and open toggle with ▾ + nested closed toggle`);

      const slide2Alts = await dialog.evaluate((dlg: HTMLElement) => Array.from(dlg.querySelectorAll('img')).map((img) => img.getAttribute('alt') ?? ''));
      assert.deepEqual(slide2Alts, ['Cell open diagram', 'Cell open icon'], `${width}: Slide 2 renders only open cell fold-out images`);

      const slide2Text = (await dialog.textContent()) ?? '';
      for (const prefix of closedPrefixes) {
        for (const forbidden of [
          `${prefix} hidden text`,
          `${prefix} file alt`,
          `${prefix} ext alt`,
          `${prefix} inner table`,
          `${prefix} nested open title`,
          `${prefix} nested open text`,
        ]) {
          assert.equal(slide2Text.includes(forbidden), false, `${width}: Slide 2 must not leak ${forbidden}`);
        }
      }

      // Network verification: Present requested ONLY open fileId and external images, and ZERO closed ones.
      const presentFileCalls = fileCalls.slice(fileStart);
      assert.equal(presentFileCalls.includes('f-open-slide'), true, `${width}: open slide fileId fetched`);
      assert.equal(presentFileCalls.includes('f-cell-open'), true, `${width}: open table cell fileId fetched`);
      assert.equal(presentFileCalls.some((id) => forbiddenFileIds.has(id)), false, `${width}: zero closed fold-out fileId requests (${presentFileCalls.join(', ')})`);

      assert.equal(externalRequests.some((r) => r.url === 'https://open-slide.example/chart.png'), true, `${width}: open slide external image fetched`);
      assert.equal(externalRequests.some((r) => r.url === 'https://cell-open.example/icon.png'), true, `${width}: open cell external image fetched`);
      assert.equal(externalRequests.some((r) => forbiddenHosts.has(new URL(r.url).hostname)), false, `${width}: zero closed fold-out external requests`);

      assert.equal(await dialog.locator('section a, section button').count(), 0, `${width}: slide body remains inert`);
      const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `${width}: zero sideways overflow (${overflow}px)`);

      await tab.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached', timeout: 5_000 });
      assert.deepEqual(errors, [], `${width}: zero page errors`);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('mounted: deleting an open subpage lands on the drive page with heading focused and does not steal focus', async () => {
  const browser = await launch();
  try {
    const subpageDoc = {
      id: 'doc1',
      title: 'Child spec',
      parent_document_id: 'parent1',
      breadcrumb: [
        { type: 'drive', id: 'd1', title: 'Engineering' },
        { type: 'document', id: 'parent1', title: 'Parent spec' },
        { type: 'document', id: 'doc1', title: 'Child spec' },
      ],
    };
    const driveDetail = {
      drive: { id: 'd1', name: 'Engineering', icon: null, kind: 'open', role: 'edit' },
    };
    const treeBody = {
      folders: [],
      documents: [
        { id: 'parent1', title: 'Parent spec', icon: null, folder_id: null, parent_document_id: null, position: 0, updated_at: '2026-11-26T00:00:00Z', last_edited_at: null, last_edited_by: null },
      ],
    };

    // 1. Deleting an open subpage lands on /drive/d1 with the drive heading focused (tabIndex -1).
    let releaseDrive1!: () => void;
    const driveGate1 = new Promise<void>((resolve) => { releaseDrive1 = resolve; });
    let markDriveRequested1!: () => void;
    const driveRequested1 = new Promise<void>((resolve) => { markDriveRequested1 = resolve; });
    const landed = await open(browser, 1280, {
      document: subpageDoc,
      mountDrive: true,
      outsideControl: true,
      deleteDocument: () => ({ status: 200, body: { success: true } }),
      driveDetail: async () => {
        markDriveRequested1();
        await driveGate1;
        return { status: 200, body: driveDetail };
      },
      driveTree: () => ({ status: 200, body: treeBody }),
      driveTrash: () => ({ status: 200, body: { items: [], folders: [] } }),
    });
    await landed.tab.getByRole('button', { name: 'More actions' }).click();
    await landed.tab.getByRole('menuitem', { name: 'Delete' }).click();
    const deleteDialog1 = landed.tab.getByRole('dialog', { name: 'Delete this document?' });
    await deleteDialog1.waitFor();
    await deleteDialog1.getByRole('button', { name: 'Delete', exact: true }).click();
    await driveRequested1;
    releaseDrive1();
    await landed.tab.getByRole('heading', { name: 'Engineering', level: 1 }).waitFor();
    const focused1 = await landed.tab.evaluate(() => ({
      tag: document.activeElement?.tagName ?? null,
      text: document.activeElement?.textContent?.trim() ?? null,
      tabIndex: document.activeElement instanceof HTMLElement ? document.activeElement.tabIndex : null,
    }));
    assert.equal(focused1.tag, 'H1', `expected drive heading focus after deleting open subpage, got ${JSON.stringify(focused1)}`);
    assert.equal(focused1.text, 'Engineering');
    assert.equal(focused1.tabIndex, -1);
    assert.deepEqual(landed.errors, []);
    await landed.tab.close();

    // 2. If the user already moved focus while the drive page is loading, landing must not steal focus.
    let releaseDrive2!: () => void;
    const driveGate2 = new Promise<void>((resolve) => { releaseDrive2 = resolve; });
    let markDriveRequested2!: () => void;
    const driveRequested2 = new Promise<void>((resolve) => { markDriveRequested2 = resolve; });
    const noSteal = await open(browser, 1280, {
      document: subpageDoc,
      mountDrive: true,
      outsideControl: true,
      deleteDocument: () => ({ status: 200, body: { success: true } }),
      driveDetail: async () => {
        markDriveRequested2();
        await driveGate2;
        return { status: 200, body: driveDetail };
      },
      driveTree: () => ({ status: 200, body: treeBody }),
      driveTrash: () => ({ status: 200, body: { items: [], folders: [] } }),
    });
    await noSteal.tab.getByRole('button', { name: 'More actions' }).click();
    await noSteal.tab.getByRole('menuitem', { name: 'Delete' }).click();
    const deleteDialog2 = noSteal.tab.getByRole('dialog', { name: 'Delete this document?' });
    await deleteDialog2.waitFor();
    await deleteDialog2.getByRole('button', { name: 'Delete', exact: true }).click();
    await driveRequested2;
    await noSteal.tab.locator('[data-outside-control]').focus();
    assert.equal(await noSteal.tab.evaluate(() => document.activeElement?.textContent), 'Outside control');
    releaseDrive2();
    await noSteal.tab.getByRole('heading', { name: 'Engineering', level: 1 }).waitFor();
    await noSteal.tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await noSteal.tab.evaluate(() => document.activeElement?.textContent), 'Outside control', 'must not steal focus after user moved focus');
    assert.deepEqual(noSteal.errors, []);
    await noSteal.tab.close();

    // 3. Normal navigation to the drive page (not via delete) does not move focus to the heading.
    const normal = await open(browser, 1280, {
      document: subpageDoc,
      mountDrive: true,
      outsideControl: true,
      driveDetail: () => ({ status: 200, body: driveDetail }),
      driveTree: () => ({ status: 200, body: treeBody }),
      driveTrash: () => ({ status: 200, body: { items: [], folders: [] } }),
    });
    await normal.tab.locator('[data-outside-control]').focus();
    await normal.tab.evaluate(() => {
      window.history.pushState(null, '', '/drive/d1');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await normal.tab.getByRole('heading', { name: 'Engineering', level: 1 }).waitFor();
    await normal.tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await normal.tab.evaluate(() => document.activeElement?.textContent), 'Outside control', 'normal navigation must not focus drive heading');
    assert.deepEqual(normal.errors, []);
    await normal.tab.close();
  } finally {
    await browser.close();
  }
});
