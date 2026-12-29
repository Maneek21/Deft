/**
 * Blind tester (#769 + #776): the real SpaceChat level picker, judged by the spec only.
 * CI only: a mounted browser harness. Made-up people only. The module boundaries and the chat harness are copied
 * from space-chat-header-hostile-mounted.test.ts; the fixture adds fail() so a held save can fail after later
 * choices are queued.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles, appHtml } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

function moduleKey(specifier: string, directory = web) {
  if (specifier.startsWith('@/')) return path.resolve(web, 'src', specifier.slice(2));
  if (specifier.startsWith('.') || path.isAbsolute(specifier)) return path.resolve(directory, specifier);
  return specifier;
}

async function bundle(contents: string, stubs: Record<string, string> = {}): Promise<string> {
  const modules = new Map(Object.entries(stubs).map(([key, value]) => [moduleKey(key), value]));
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents }, bundle: true, write: false,
    platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' }, alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [{ name: 'hostile-test-boundaries', setup(builder: any) {
      builder.onResolve({ filter: /.*/ }, (args: any) => {
        const key = moduleKey(args.path, args.resolveDir);
        if (modules.has(key)) return { path: key, namespace: 'hostile-stub' };
      });
      builder.onLoad({ filter: /.*/, namespace: 'hostile-stub' }, (args: any) => ({ contents: modules.get(args.path), loader: 'tsx', resolveDir: web }));
    } }],
  });
  return result.outputFiles[0].text;
}

// Exercise the real SpaceChat state, save callbacks, context synchronization and slash-command handlers.
// Only unrelated child surfaces, auth, network, SWR and the rich editor are replaced. The header,
// ChatContext, serialWrites and SpaceChat itself are production modules, with no source extraction.
const nullExports = (...names: string[]) => names.map(name => `export const ${name} = () => null;`).join('\n');
const CHAT_STUBS: Record<string, string> = {
  '@/lib/api': 'export const hasStoredSessionChanged = () => false; export const isSameWebSession = () => true; export const readStoredAccessToken = () => "t"; export const readStoredRefreshToken = () => null; export const api = { getAccessToken: () => "t", get: (...args) => window.__fixture.get(...args), patch: (...args) => window.__fixture.patch(...args), post: async () => new Response("{}"), delete: async () => new Response("{}") }; export const hasReadAhead = () => false; export const parseRetryAfterMs = () => 0; export const refreshBackoffDelayMs = () => 1000;',
  '@/lib/socket': 'export const getSocket = () => { throw new Error("No live socket is expected in this fixture"); };',
  '@/lib/quick-actions': 'export const createNoteInChat = async () => ({ ok: false }); export const openDeftyDm = async () => false; export const openDeftyDmOutcome = async () => ({ ok: false }); export const deftyOpenProblem = () => null;',
  '@/lib/auth-context': 'export const useAuth = () => ({ user: { id: "fern", name: "Fern Vale" }, sessionCacheScope: "hostile-fictional-session" });',
  'next/navigation': 'export const useRouter = () => ({ push() {}, replace() {} });',
  'swr': 'export default function useSWR() { return { data: {}, isLoading: false }; } export const mutate = async () => {};',
  '@/lib/feature-flags': 'export const HUDDLES_ENABLED = false;',
  '@/lib/editor/chat-commands': 'export const setCurrentSpaceMuted = value => { window.__slashMuted = value; };',
  '@/hooks/use-room-pending-approvals-refresh': 'export const ROOM_PENDING_APPROVALS_REFRESH_MS = 15000; export const roomPendingApprovalsRequest = async () => new Response("[]"); export const useRoomPendingApprovalsRefresh = () => {};',
  '@/hooks/use-retained-approval-failures': 'export const useRetainedApprovalFailures = () => ({ retain() {}, retainedFor: () => [] });',
  '@/components/defty-working-indicator': 'export const useDeftyWorking = () => []; export const visibleDeftyWork = () => []; export const DeftyWorkingIndicator = () => null;',
  '@/components/native-mention-markdown': nullExports('NativeMentionMarkdown'),
  '@/components/native-mention-content': nullExports('NativeMentionContent'),
  '@/components/file-upload': 'export const FileDropZone = ({ children }) => children; export const useFileUpload = () => ({ uploadFile: async () => null, uploadFiles: async () => [], uploading: false, progress: [], error: null, setError() {} }); export const UploadProgress = () => null;',
  '@/components/rich-composer': 'import React from "react"; export const SCHEDULE_WITH_DOCUMENTS = "documents"; export const RichComposer = ({ onSlashCommand }) => <div><button onClick={() => onSlashCommand("mute", "")}>Run /mute</button><button onClick={() => onSlashCommand("unmute", "")}>Run /unmute</button></div>;',
  '@/components/documents/document-card': nullExports('MessageDocuments', 'useDocumentCardsRefresh', 'messageAuthor', 'messageLinkPreviews'),
  '@/components/documents/document-picker': nullExports('DocumentPicker', 'PendingDocuments'),
  '@/components/documents/space-docs-tab': nullExports('SpaceDocsTab'),
  '@/components/slash-command-autocomplete': 'export const parseReminderTime = () => null;',
  '@/components/confirm-dialog': 'export default () => null;',
  '@/lib/editor/native-mention-extension': 'export const NativeMention = { extend: () => ({}) };',
  '@tiptap/react': 'export const useEditor = () => null; export const EditorContent = () => null;',
  '@deft/doc-schema/own-classes': 'export const StarterKitWithOwnClasses = {}; export const withOwnLinkClass = (link) => link;',
  '@tiptap/extension-link': 'export default {};',
};
for (const [file, names] of Object.entries({
  'emoji-picker': ['EmojiPicker'], 'lightbox': ['Lightbox'], 'empty-state': ['EmptyState'],
  'space-members-panel': ['SpaceMembersPanel'], 'task-from-chat': ['TaskFromChat'], 'pinned-messages': ['PinnedBar'],
  'scheduled-panel': ['ScheduledPanel'], 'knowledge-panel': ['KnowledgePanel'], 'mobile-action-sheet': ['MobileActionSheet'],
  'clip-card': ['ClipCard'], 'protected-file': ['ProtectedDownload', 'ProtectedImage'],
  'agent-message-blocks': ['AgentMessageBlocks'], 'agent-action-card': ['AgentActionCard'],
  'clip-recorder': ['ClipRecorder'], 'user-profile-card': ['UserProfileCard'], 'jump-to-latest-pill': ['JumpToLatestPill'],
})) CHAT_STUBS[`@/components/${file}`] = nullExports(...names);

const CHAT_HARNESS = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SpaceChat } from './src/components/space-chat';
import { Toasts } from './src/components/toast';
import { ChatContext } from './src/lib/chat-context';
const stored = [
  { id: 'cedar', name: 'cedar-room', type: 'public', notification_level: 'mentions', is_muted: false },
  { id: 'birch', name: 'Fern Vale, Nori Reed', type: 'dm', notification_level: 'nothing', is_muted: true },
];
const snapshot = () => stored.map(s => ({ ...s }));
const response = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const requests = [];
window.__fixture = {
  requests, hold: false,
  offline: false,
  get: async url => { if (window.__fixture.offline) throw new TypeError('Failed to fetch'); return response(url === '/api/spaces' ? snapshot() : url.startsWith('/api/messages/') ? { messages: [], next_cursor: null } : []); },
  patch: (url, body) => window.__fixture.offline ? Promise.reject(new TypeError('Failed to fetch')) : new Promise((resolve, reject) => {
    const request = { url, body, done: false, release() {
      if (request.done) throw new Error('request already released');
      request.done = true;
      const space = stored.find(s => url.startsWith('/api/spaces/' + s.id + '/'));
      if (!space) throw new Error('unexpected write ' + url);
      if (url.endsWith('/notification-level')) { space.notification_level = body.level; space.is_muted = body.level === 'nothing'; }
      else if (url.endsWith('/mute')) { space.is_muted = body.muted; if (!body.muted && space.notification_level === 'nothing') space.notification_level = 'all'; }
      else throw new Error('unexpected write ' + url);
      resolve(response({ success: true }));
    }, fail() {
      if (request.done) throw new Error('request already settled');
      request.done = true;
      reject(new TypeError('Failed to fetch'));
    } };
    requests.push(request);
    if (!window.__fixture.hold) request.release();
  }),
};
const noop = () => {};
function Harness() {
  const [spaces, setSpaces] = useState(snapshot);
  const [id, setId] = useState('cedar');
  const [generation, setGeneration] = useState(0);
  const refreshSpaces = () => { window.__refreshes = (window.__refreshes || 0) + 1; return window.__fixture.get('/api/spaces').then(r => r.json()).then(setSpaces, () => { window.__refreshFailed = true; }); };
  const current = spaces.find(s => s.id === id);
  window.__snapshot = snapshot;
  return <ChatContext.Provider value={{ spaces, activeSpaceId: id, setActiveSpaceId: setId,
    syncActiveSpaceIdFromUrl: setId, presence: new Map(), threadMessage: null, setThreadMessage: noop,
    unreadCounts: new Map(), mentionCounts: new Map(), markSpaceRead: noop, refreshSpaces, orgMembers: [],
    openDmWith: async () => false, huddleBusy: false, huddleError: null, clearHuddleError: noop, activeHuddles: new Map() }}>
    <button onClick={() => setId('cedar')}>Visit Cedar</button><button onClick={() => setId('birch')}>Visit Birch DM</button>
    <button onClick={refreshSpaces}>Refresh spaces</button><button onClick={() => { refreshSpaces(); setGeneration(g => g + 1); }}>Remount chat</button>
    <div style={{ height: 500 }}><SpaceChat key={generation} spaceId={id} spaceName={current.name} spaceType={current.type}/></div><Toasts />
  </ChatContext.Provider>;
}
createRoot(document.getElementById('root')).render(<Harness/>);`;

async function mountedChat() {
  const css = await appStyles(['src/components/space-chat-header.tsx', 'src/components/space-chat.tsx']);
  const js = await bundle(CHAT_HARNESS, CHAT_STUBS);
  const browser = await launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    // A routed document gives the real chat effects a same-origin localStorage
    // without a server or external network. No access token means no socket.
    await page.route('https://chat-levels-blind.example.test/**', (route: any) => route.fulfill({
      status: 200, contentType: 'text/html', body: appHtml({ theme: 'light', css }),
    }));
    await page.goto('https://chat-levels-blind.example.test/');
    await page.addScriptTag({ content: js });
    await page.getByRole('heading', { name: 'cedar-room', exact: true }).waitFor();
    await page.getByRole('combobox', { name: /^Space alerts: / }).waitFor();
    await page.waitForFunction(() => document.querySelector('select')?.value === 'mentions');
    return { browser, page, errors };
  } catch (error) { await browser.close(); throw error; }
}

const waitLevel = (page: any, level: string, timeout = 5000) => page.waitForFunction((expected: string) => document.querySelector('select')?.value === expected, level, { timeout });
const settled = (page: any, count: number) => page.waitForFunction((n: number) => (window as any).__fixture.requests.length === n, count);
const shown = (page: any) => page.evaluate(() => document.querySelector('select')?.value);
const server = (page: any, index = 0) => page.evaluate((i: number) => { const s = (window as any).__snapshot()[i]; return [s.notification_level, s.is_muted]; }, index);
const pause = (page: any, ms: number) => page.evaluate((wait: number) => new Promise((resolve) => setTimeout(resolve, wait)), ms);

// Spec: a choice that cannot be saved goes back to the last level the server confirmed for that space.
// Offline, a picker choice fails while a /mute typed after it waits in the same queue; the /mute then fails too.
for (const command of ['/mute', '/unmute'] as const) {
  test(`blind: offline, a failed choice followed by a failed ${command} does not leave the unsaved choice on screen`, async () => {
    const { browser, page } = await mountedChat();
    try {
      await waitLevel(page, 'mentions');
      await page.evaluate(() => { (window as any).__fixture.hold = true; });
      await page.getByRole('combobox').selectOption('all');
      await settled(page, 1);
      await page.getByRole('button', { name: `Run ${command}`, exact: true }).click();
      await pause(page, 50);
      // The connection drops: the held save fails, and so does everything after it.
      await page.evaluate(() => { (window as any).__fixture.offline = true; (window as any).__fixture.requests[0].fail(); });
      await page.getByText(/Couldn.t change alerts/).first().waitFor();
      await pause(page, 300);
      assert.deepEqual(await server(page), ['mentions', false], 'nothing was saved');
      assert.equal(await page.evaluate(() => (window as any).__fixture.requests.length), 1, `the ${command} write never reached the server`);
      const level = await shown(page);
      assert.equal(level, 'mentions', `the picker must go back to the confirmed Mentions only, not keep the unsaved "${level}"`);
      assert.equal(await page.getByRole('combobox').getAttribute('aria-label'), 'Space alerts: Mentions only');
    } finally { await browser.close(); }
  });
}

// Spec: a save that succeeds shows its level even if the list cannot be fetched afterwards. Here the person leaves
// the channel and comes back while the save is still on its way.
test('blind: a save that lands after a switch away and back shows its level although the list cannot be fetched', async () => {
  const { browser, page } = await mountedChat();
  try {
    await waitLevel(page, 'mentions');
    await page.evaluate(() => { (window as any).__fixture.hold = true; });
    await page.getByRole('combobox').selectOption('nothing');
    await settled(page, 1);
    await page.getByRole('button', { name: 'Visit Birch DM', exact: true }).click();
    await page.getByRole('heading', { name: 'Nori Reed', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Visit Cedar', exact: true }).click();
    await page.getByRole('heading', { name: 'cedar-room', exact: true }).waitFor();
    // The list cannot be fetched from here on; the held save itself still succeeds.
    await page.evaluate(() => { (window as any).__fixture.offline = true; (window as any).__fixture.requests[0].release(); });
    await page.waitForFunction(() => (window as any).__refreshFailed === true);
    assert.deepEqual(await server(page), ['nothing', true], 'the save landed');
    await pause(page, 300);
    const level = await shown(page);
    assert.equal(level, 'nothing', `the saved Mute must show, not "${level}"`);
    // And a later failed choice goes back to that saved Mute.
    await page.getByRole('combobox').selectOption('all');
    await page.getByText(/Couldn.t change alerts/).first().waitFor();
    await waitLevel(page, 'nothing');
  } finally { await browser.close(); }
});

// Spec: saves land in the order made, last choice wins, across the picker and the slash commands, in two spaces.
test('blind: interleaved choices in two spaces land in order and the last of each wins', async () => {
  const { browser, page, errors } = await mountedChat();
  try {
    await waitLevel(page, 'mentions');
    await page.evaluate(() => { (window as any).__fixture.hold = true; });
    const picker = page.getByRole('combobox');
    await picker.selectOption('nothing');
    await page.getByRole('button', { name: 'Run /unmute', exact: true }).click();
    await picker.selectOption('all');
    await page.getByRole('button', { name: 'Visit Birch DM', exact: true }).click();
    await page.getByRole('heading', { name: 'Nori Reed', exact: true }).waitFor();
    await page.getByRole('combobox').selectOption('mentions');
    await page.getByRole('combobox').selectOption('all');
    await waitLevel(page, 'all');
    // Release whatever has started, one at a time: only one write is ever in flight.
    for (let index = 0; index < 5; index++) {
      await settled(page, index + 1);
      assert.equal(await page.evaluate(() => (window as any).__fixture.requests.filter((r: any) => !r.done).length), 1, 'one write in flight');
      await page.evaluate((i: number) => (window as any).__fixture.requests[i].release(), index);
    }
    await page.waitForFunction(() => (window as any).__fixture.requests.every((r: any) => r.done));
    assert.deepEqual(await page.evaluate(() => (window as any).__fixture.requests.map((r: any) => [r.url, r.body])), [
      ['/api/spaces/cedar/notification-level', { level: 'nothing' }],
      ['/api/spaces/cedar/mute', { muted: false }],
      ['/api/spaces/cedar/notification-level', { level: 'all' }],
      ['/api/spaces/birch/notification-level', { level: 'mentions' }],
      ['/api/spaces/birch/notification-level', { level: 'all' }],
    ]);
    assert.deepEqual(await server(page, 0), ['all', false]);
    assert.deepEqual(await server(page, 1), ['all', false]);
    await waitLevel(page, 'all');
    await page.getByRole('button', { name: 'Visit Cedar', exact: true }).click();
    await page.getByRole('heading', { name: 'cedar-room', exact: true }).waitFor();
    await waitLevel(page, 'all');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
