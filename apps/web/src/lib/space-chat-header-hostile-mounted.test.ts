/** CI only: write these tests locally; run the mounted browser harness in CI. */
// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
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

const HEADER_HARNESS = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SpaceChatHeader } from './src/components/space-chat-header';
function Harness() {
  const c = window.__config;
  const [level, setLevel] = useState(c.level);
  return <div className="px-3 md:px-5" style={{ width: c.width || '100%' }}>
    <SpaceChatHeader isDm={c.dm} name={c.name} topic="A very long fictional observatory topic repeated until the available space is exhausted"
      activeTab="chat" onTab={() => {}} pinCount={123} memberCount={4567}
      onMembers={() => { window.__members = (window.__members || 0) + 1; }}
      notifyLevel={level} onNotifyLevel={next => { setLevel(next); window.__chosen = next; }}
      huddle={c.huddle ? <button className="deft-pill" aria-label="Fictional active huddle"><span className="hidden md:inline">In Huddle</span></button> : null}
      recapLoading={c.busy} onCatchUp={() => {}} showKnowledge onToggleKnowledge={() => {}} />
  </div>;
}
createRoot(document.getElementById('root')).render(<Harness/>);`;

// Review r4: this case's check that every control fits one 48 px row (560 px, a huddle, big counts) moved to its
// own change, "chat header fits a narrow pane": master's header overflows there too. Here the level picker keeps the
// old mute toggle's box, stays whole and works.
test('R2: in a 560px desktop pane with long names, counts and a huddle, the level picker keeps the mute toggle\'s box and works', async (t) => {
  const css = await appStyles(['src/components/space-chat-header.tsx']);
  const js = await bundle(HEADER_HARNESS);
  const browser = await launch();
  try {
    for (const theme of ['light', 'dark'] as const) {
      for (const dm of [false, true]) await t.test(`${theme} ${dm ? 'DM' : 'channel'}`, async () => {
        const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1200, height: 800 } });
        try {
          const page = await context.newPage();
          const errors: string[] = [];
          page.on('pageerror', (error: Error) => errors.push(error.message));
          await page.setContent(appHtml({ theme, css }));
          await page.evaluate((dm: boolean) => { (window as any).__config = {
            dm, name: dm ? 'Fictional Nori Vale, Fictional Luma Reed and the Observatory Team' : 'fictional-observatory-planning-and-instrumentation-for-a-very-long-season',
            width: '560px', level: 'mentions', huddle: true, busy: true,
          }; }, dm);
          await page.addScriptTag({ content: js });
          const row = page.locator('[data-chat-header]');
          await row.waitFor();
          assert.equal(Math.round((await row.boundingBox())!.height), 48, 'one desktop row even with Reading... and an active huddle');
          const picker = page.getByRole('combobox');
          const pill = row.locator('label', { has: picker });
          const box = (await pill.boundingBox())!;
          const knowledge = (await page.getByRole('button', { name: 'Close knowledge panel' }).boundingBox())!;
          assert.deepEqual([Math.round(box.width), Math.round(box.height)], [36, 30], `the picker is the old toggle's box: ${JSON.stringify(box)}`);
          assert.deepEqual([Math.round(knowledge.width), Math.round(knowledge.height)], [36, 30], 'as Knowledge beside it is');
          const icon = (await pill.locator('svg').boundingBox())!;
          assert.ok(icon.width >= 12 && icon.x >= box.x && icon.x + icon.width <= box.x + box.width && icon.y >= box.y && icon.y + icon.height <= box.y + box.height,
            `the icon is whole inside the picker: ${JSON.stringify(icon)}`);
          assert.equal(await pill.locator('svg').getAttribute('data-icon'), 'at-sign');
          assert.equal(await picker.getAttribute('aria-label'), `${dm ? 'Alerts' : 'Space alerts'}: Mentions only`);
          assert.equal(await picker.inputValue(), 'mentions');
          await picker.selectOption('nothing');
          assert.equal(await page.evaluate(() => (window as any).__chosen), 'nothing', 'the picker works');
          assert.equal(await pill.locator('svg').getAttribute('data-icon'), 'bell-off');
          assert.equal(await picker.getAttribute('aria-label'), `${dm ? 'Alerts' : 'Space alerts'}: Mute`);
          assert.equal(await page.getByRole('button', { name: 'More space actions' }).isVisible(), false);
          assert.deepEqual(errors, []);
        } finally { await context.close(); }
      });
    }
  } finally { await browser.close(); }
});

test('R3/R5: a 320px phone and a 390px phone expose exactly one checked radio, all choices and Members without sideways scroll', async (t) => {
  const css = await appStyles(['src/components/space-chat-header.tsx']);
  const js = await bundle(HEADER_HARNESS);
  const browser = await launch();
  try {
    for (const width of [320, 390]) {
      for (const dm of [false, true]) await t.test(`${width}px ${dm ? 'DM' : 'channel'}`, async () => {
        const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width, height: 844 }, hasTouch: true, isMobile: true });
        try {
          const page = await context.newPage();
          const errors: string[] = [];
          page.on('pageerror', (error: Error) => errors.push(error.message));
          await page.setContent(appHtml({ theme: 'dark', css }));
          await page.evaluate((dm: boolean) => { (window as any).__config = {
            dm, name: 'Fictional-very-long-name-for-the-observatory-and-its-entire-team', level: 'nothing', busy: false,
          }; }, dm);
          await page.addScriptTag({ content: js });
          const more = page.getByRole('button', { name: 'More space actions' });
          await more.waitFor();
          assert.equal(await page.getByRole('combobox').count(), 0, 'the desktop picker is not in the phone accessibility tree');
          for (const label of ['Catch up on this space', 'More space actions']) {
            const box = (await page.getByRole('button', { name: label }).boundingBox())!;
            assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5, `${label} is fully on screen`);
          }
          for (const [current, next, label] of [['Mute', 'mentions', 'Mentions only'], ['Mentions only', 'all', 'All messages'], ['All messages', 'nothing', 'Mute']]) {
            await more.click();
            // Since 167 More also lists the views (Chat, Docs) as radios first; the levels follow, after Members.
            const radios = page.getByRole('menuitemradio');
            await radios.first().waitFor();
            assert.equal(await radios.count(), 5);
            assert.deepEqual(await radios.allTextContents(), ['Chat', 'Docs', 'All messages', 'Mentions only', 'Mute']);
            const checkedLevels = await radios.evaluateAll((els: Element[]) => els
              .filter((el) => ['All messages', 'Mentions only', 'Mute'].includes(el.textContent?.trim() ?? '') && el.getAttribute('aria-checked') === 'true').length);
            assert.equal(checkedLevels, 1, 'exactly one level is checked');
            assert.equal(await page.getByRole('menuitemradio', { name: current, exact: true }).getAttribute('aria-checked'), 'true');
            const menu = (await page.getByRole('dialog', { name: 'Space actions' }).boundingBox())!;
            assert.ok(menu.x >= -0.5 && menu.x + menu.width <= width + 0.5, 'the open menu fits the phone');
            await page.getByRole('menuitemradio', { name: label, exact: true }).click();
            await page.waitForFunction((expected: string) => (window as any).__chosen === expected, next);
            await page.getByRole('dialog', { name: 'Space actions' }).waitFor({ state: 'hidden' });
          }
          await more.click();
          await page.getByRole('menuitem', { name: 'Members (4567)', exact: true }).click();
          assert.equal(await page.evaluate(() => (window as any).__members), 1);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scrolling, including after opening More');
          assert.deepEqual(errors, []);
        } finally { await context.close(); }
      });
    }
  } finally { await browser.close(); }
});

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
  // holdGet keeps a space list read as it was when asked for, until heldGets[i]() lets it land (an older list).
  holdGet: false, heldGets: [],
  get: async url => {
    if (window.__fixture.offline) throw new TypeError('Failed to fetch');
    if (url === '/api/spaces' && window.__fixture.holdGet) { const list = snapshot(); return new Promise(resolve => window.__fixture.heldGets.push(() => resolve(response(list)))); }
    return response(url === '/api/spaces' ? snapshot() : url.startsWith('/api/messages/') ? { messages: [], next_cursor: null } : []);
  },
  patch: (url, body) => window.__fixture.offline ? Promise.reject(new TypeError('Failed to fetch')) : new Promise(resolve => {
    const request = { url, body, done: false, release() {
      if (request.done) throw new Error('request already released');
      request.done = true;
      const space = stored.find(s => url.startsWith('/api/spaces/' + s.id + '/'));
      if (!space) throw new Error('unexpected write ' + url);
      if (url.endsWith('/notification-level')) { space.notification_level = body.level; space.is_muted = body.level === 'nothing'; }
      else if (url.endsWith('/mute')) { space.is_muted = body.muted; if (!body.muted && space.notification_level === 'nothing') space.notification_level = 'all'; }
      else throw new Error('unexpected write ' + url);
      resolve(response({ success: true }));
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
  // As the app's layout does: a newer load of the list makes an older one that has not landed yet drop its answer.
  const refreshSpaces = () => {
    window.__refreshes = (window.__refreshes || 0) + 1;
    const load = window.__loads = (window.__loads || 0) + 1;
    return window.__fixture.get('/api/spaces').then(r => r.json()).then(list => { if (load === window.__loads) setSpaces(list); }, () => { window.__refreshFailed = true; });
  };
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
    const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    // A routed document gives the real chat effects a same-origin localStorage
    // without a server or external network. No access token means no socket.
    await page.route('https://notification-hostile.example.test/**', (route: any) => route.fulfill({
      status: 200, contentType: 'text/html', body: appHtml({ theme: 'light', css }),
    }));
    await page.goto('https://notification-hostile.example.test/');
    await page.addScriptTag({ content: js });
    await page.getByRole('heading', { name: 'cedar-room', exact: true }).waitFor();
    await page.getByRole('combobox', { name: /^Space alerts: / }).waitFor();
    await page.waitForFunction(() => document.querySelector('select')?.value === 'mentions');
    return { browser, page, errors };
  } catch (error) { await browser.close(); throw error; }
}

const waitLevel = (page: any, level: string) => page.waitForFunction((expected: string) => document.querySelector('select')?.value === expected, level);

test('R4/R5: the real chat hydrates each channel/DM preference, round-trips choices after remount, and follows /mute and /unmute', async () => {
  const { browser, page, errors } = await mountedChat();
  try {
    await page.getByRole('button', { name: 'Visit Birch DM', exact: true }).click();
    await page.getByRole('heading', { name: 'Nori Reed', exact: true }).waitFor();
    await page.getByRole('combobox', { name: /^Alerts: / }).waitFor();
    await waitLevel(page, 'nothing');
    await page.getByRole('button', { name: 'Visit Cedar', exact: true }).click();
    await waitLevel(page, 'mentions');
    await page.getByRole('button', { name: 'Run /mute', exact: true }).click();
    await waitLevel(page, 'nothing');
    await page.waitForFunction(() => (window as any).__slashMuted === true);
    await page.getByRole('button', { name: 'Run /unmute', exact: true }).click();
    await waitLevel(page, 'mentions');
    await page.getByRole('combobox').selectOption('nothing');
    await page.waitForFunction(() => (window as any).__snapshot()[0].notification_level === 'nothing');
    await page.getByRole('button', { name: 'Run /unmute', exact: true }).click();
    await waitLevel(page, 'all');
    await page.getByRole('combobox').selectOption('mentions');
    await page.waitForFunction(() => (window as any).__snapshot()[0].notification_level === 'mentions');
    await page.getByRole('button', { name: 'Remount chat', exact: true }).click();
    await waitLevel(page, 'mentions');
    const requests = await page.evaluate(() => (window as any).__fixture.requests.map((r: any) => ({ url: r.url, body: r.body })));
    assert.deepEqual(requests, [
      { url: '/api/spaces/cedar/mute', body: { muted: true } },
      { url: '/api/spaces/cedar/mute', body: { muted: false } },
      { url: '/api/spaces/cedar/notification-level', body: { level: 'nothing' } },
      { url: '/api/spaces/cedar/mute', body: { muted: false } },
      { url: '/api/spaces/cedar/notification-level', body: { level: 'mentions' } },
    ]);
    assert.equal(await page.evaluate(() => (window as any).__snapshot()[1].notification_level), 'nothing', 'the DM choice is untouched');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('R4: three rapid choices survive a channel switch and persist the last choice without refreshing intermediate saves', async () => {
  const { browser, page, errors } = await mountedChat();
  try {
    await page.evaluate(() => { (window as any).__fixture.hold = true; });
    const picker = page.getByRole('combobox');
    await picker.selectOption('nothing');
    await picker.selectOption('all');
    await picker.selectOption('mentions');
    await waitLevel(page, 'mentions');
    await page.waitForFunction(() => (window as any).__fixture.requests.length === 1);
    await page.getByRole('button', { name: 'Visit Birch DM', exact: true }).click();
    await waitLevel(page, 'nothing');
    for (let index = 0; index < 3; index++) {
      await page.waitForFunction((i: number) => (window as any).__fixture.requests.length > i, index);
      assert.equal(await page.evaluate(() => (window as any).__refreshes || 0), 0, 'no refresh before the final save settles');
      await page.evaluate((i: number) => (window as any).__fixture.requests[i].release(), index);
    }
    await page.waitForFunction(() => (window as any).__refreshes === 1);
    await waitLevel(page, 'nothing');
    await page.getByRole('button', { name: 'Visit Cedar', exact: true }).click();
    await waitLevel(page, 'mentions');
    assert.deepEqual(await page.evaluate(() => (window as any).__fixture.requests.map((r: any) => [r.url, r.body.level])), [
      ['/api/spaces/cedar/notification-level', 'nothing'], ['/api/spaces/cedar/notification-level', 'all'], ['/api/spaces/cedar/notification-level', 'mentions'],
    ], 'queued callbacks keep the channel where the choice was made');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

// Review r4: a level that cannot be saved must not stay on screen as if it were.
test('R4: a level that cannot be saved (offline) goes back to the saved one and says so; back online the same choice saves', async () => {
  const { browser, page, errors } = await mountedChat();
  try {
    await page.evaluate(() => { (window as any).__fixture.offline = true; });
    await page.getByRole('combobox').selectOption('nothing');
    await waitLevel(page, 'mentions');
    await page.getByText(/Couldn.t change alerts/).first().waitFor();
    assert.equal(await page.getByRole('combobox').getAttribute('aria-label'), 'Space alerts: Mentions only', 'the picker names the saved level again');
    assert.deepEqual(await page.evaluate(() => { const s = (window as any).__snapshot()[0]; return [s.notification_level, s.is_muted]; }), ['mentions', false]);
    await page.evaluate(() => { (window as any).__fixture.offline = false; });
    await page.getByRole('combobox').selectOption('nothing');
    await page.waitForFunction(() => (window as any).__snapshot()[0].notification_level === 'nothing');
    await waitLevel(page, 'nothing');
    assert.deepEqual(errors, [], 'no unhandled rejection');
  } finally { await browser.close(); }
});

// Review r5: a rollback goes back to the level confirmed for the space it was chosen in, after slash commands.
const settled = (page: any, count: number) => page.waitForFunction((n: number) => (window as any).__fixture.requests.length === n, count);
const release = (page: any, index: number) => page.evaluate((i: number) => (window as any).__fixture.requests[i].release(), index);

test('R5: /mute finishing in one channel does not change the level another space rolls back to', async () => {
  const { browser, page, errors } = await mountedChat();
  try {
    // The DM saves All messages first, online.
    await page.getByRole('button', { name: 'Visit Birch DM', exact: true }).click();
    await page.getByRole('heading', { name: 'Nori Reed', exact: true }).waitFor();
    await waitLevel(page, 'nothing');
    await page.getByRole('combobox').selectOption('all');
    await page.waitForFunction(() => (window as any).__snapshot()[1].notification_level === 'all');
    const before = await page.evaluate(() => (window as any).__fixture.requests.length);
    // /mute in Cedar is held; meanwhile the DM's next choice queues behind it and then cannot be saved.
    await page.getByRole('button', { name: 'Visit Cedar', exact: true }).click();
    await waitLevel(page, 'mentions');
    await page.evaluate(() => { (window as any).__fixture.hold = true; });
    await page.getByRole('button', { name: 'Run /mute', exact: true }).click();
    await settled(page, before + 1);
    await page.getByRole('button', { name: 'Visit Birch DM', exact: true }).click();
    await page.getByRole('heading', { name: 'Nori Reed', exact: true }).waitFor();
    await waitLevel(page, 'all');
    await page.getByRole('combobox').selectOption('mentions');
    await page.evaluate(() => { (window as any).__fixture.offline = true; });
    await release(page, before);
    await page.getByText(/Couldn.t change alerts/).first().waitFor();
    await waitLevel(page, 'all');
    assert.equal(await page.getByRole('combobox').getAttribute('aria-label'), 'Alerts: All messages', 'the DM shows its own saved level, not the muted channel\'s');
    assert.deepEqual(await page.evaluate(() => (window as any).__snapshot().map((s: any) => [s.notification_level, s.is_muted])), [['mentions', true], ['all', false]]);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('R5: after /mute then /unmute keep Mentions only, a failed choice rolls back to Mentions only', async () => {
  const { browser, page, errors } = await mountedChat();
  try {
    await waitLevel(page, 'mentions');
    await page.evaluate(() => { (window as any).__fixture.hold = true; });
    await page.getByRole('button', { name: 'Run /mute', exact: true }).click();
    await settled(page, 1);
    await page.getByRole('button', { name: 'Run /unmute', exact: true }).click();
    await page.getByRole('combobox').selectOption('all');
    await release(page, 0);
    await settled(page, 2);
    await page.evaluate(() => { (window as any).__fixture.offline = true; });
    await release(page, 1);
    await page.getByText(/Couldn.t change alerts/).first().waitFor();
    await waitLevel(page, 'mentions');
    assert.equal(await page.getByRole('combobox').getAttribute('aria-label'), 'Space alerts: Mentions only');
    assert.deepEqual(await page.evaluate(() => { const s = (window as any).__snapshot()[0]; return [s.notification_level, s.is_muted]; }), ['mentions', false]);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

// Review r6: going back to a space must not replace what was confirmed since the space list was fetched.
test('R6: after a switch away and back, a failed choice rolls back to the Mute confirmed while away, not the older list', async () => {
  const { browser, page, errors } = await mountedChat();
  try {
    await waitLevel(page, 'mentions');
    await page.evaluate(() => { (window as any).__fixture.hold = true; });
    await page.getByRole('button', { name: 'Run /mute', exact: true }).click();
    await settled(page, 1);
    await page.getByRole('button', { name: 'Visit Birch DM', exact: true }).click();
    await page.getByRole('heading', { name: 'Nori Reed', exact: true }).waitFor();
    await page.getByRole('combobox').selectOption('all');
    await release(page, 0);
    await settled(page, 2);
    // Cedar's Mute is saved; the DM's save is still held, so the space list has not been fetched again.
    await page.getByRole('button', { name: 'Visit Cedar', exact: true }).click();
    await page.getByRole('heading', { name: 'cedar-room', exact: true }).waitFor();
    await waitLevel(page, 'nothing');
    await page.getByRole('combobox').selectOption('all');
    await page.evaluate(() => { (window as any).__fixture.offline = true; });
    await release(page, 1);
    await page.getByText(/Couldn.t change alerts/).first().waitFor();
    await waitLevel(page, 'nothing');
    assert.equal(await page.getByRole('combobox').getAttribute('aria-label'), 'Space alerts: Mute');
    assert.deepEqual(await page.evaluate(() => (window as any).__snapshot().map((s: any) => [s.notification_level, s.is_muted])), [['mentions', true], ['all', false]]);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('R4/R5: /unmute chosen after an in-flight Mute picker save remains the final persisted choice', async () => {
  const { browser, page, errors } = await mountedChat();
  try {
    await page.evaluate(() => { (window as any).__fixture.hold = true; });
    await page.getByRole('combobox').selectOption('nothing');
    await page.waitForFunction(() => (window as any).__fixture.requests.length === 1);
    await page.getByRole('button', { name: 'Run /unmute', exact: true }).click();
    // Release any writes already started in reverse network order. If the slash
    // command shares the queue, only the first request exists until it settles.
    await page.evaluate(() => {
      const requests = (window as any).__fixture.requests;
      if (requests.length > 1) requests[1].release();
      requests[0].release();
    });
    await page.waitForFunction(() => (window as any).__fixture.requests.length === 2);
    await page.evaluate(() => {
      const last = (window as any).__fixture.requests[1];
      if (!last.done) last.release();
    });
    await page.waitForFunction(() => (window as any).__fixture.requests.every((r: any) => r.done));
    await page.getByRole('button', { name: 'Refresh spaces', exact: true }).click();
    await waitLevel(page, 'all');
    assert.deepEqual(await page.evaluate(() => {
      const s = (window as any).__snapshot()[0];
      return [s.notification_level, s.is_muted];
    }), ['all', false], 'the later unmute must survive a slow earlier picker response');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

// Review r9: a space list fetched while a choice is still saving must not replace the choice on screen or the level a
// later failed choice goes back to; a save that succeeds shows its level even when the list cannot be fetched after.
test('R9: a list refresh during a pending Mute keeps Mute; the save then shows Mute although the next list cannot be fetched', async () => {
  const { browser, page, errors } = await mountedChat();
  try {
    await waitLevel(page, 'mentions');
    await page.evaluate(() => { (window as any).__fixture.hold = true; });
    await page.getByRole('combobox').selectOption('nothing');
    await settled(page, 1);
    await page.getByRole('button', { name: 'Refresh spaces', exact: true }).click();
    await page.waitForFunction(() => (window as any).__refreshes === 1);
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
    assert.equal(await page.evaluate(() => document.querySelector('select')?.value), 'nothing', 'the list fetched before the save lands does not move the picker');
    await page.evaluate(() => { (window as any).__fixture.offline = true; });
    await release(page, 0);
    await page.waitForFunction(() => (window as any).__refreshFailed === true);
    await waitLevel(page, 'nothing');
    assert.equal(await page.getByRole('combobox').getAttribute('aria-label'), 'Space alerts: Mute');
    await page.getByRole('combobox').selectOption('all');
    await page.getByText(/Couldn.t change alerts/).first().waitFor();
    await waitLevel(page, 'nothing');
    assert.equal(await page.getByRole('combobox').getAttribute('aria-label'), 'Space alerts: Mute', 'a failed choice goes back to the saved Mute');
    assert.deepEqual(await page.evaluate(() => { const s = (window as any).__snapshot()[0]; return [s.notification_level, s.is_muted]; }), ['nothing', true]);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

// Review r10: a list asked for before a save landed, and landing while another space's save is still on its way, is
// older than that save: it must not replace it, even when the list fetched after the last save cannot be had.
test('R10: an older list landing while another space saves does not undo a saved level', async () => {
  const { browser, page, errors } = await mountedChat();
  try {
    await waitLevel(page, 'mentions');
    await page.evaluate(() => { (window as any).__fixture.holdGet = true; });
    await page.getByRole('button', { name: 'Refresh spaces', exact: true }).click();
    await page.waitForFunction(() => (window as any).__fixture.heldGets.length === 1);
    await page.evaluate(() => { (window as any).__fixture.holdGet = false; (window as any).__fixture.hold = true; });
    await page.getByRole('combobox').selectOption('all');
    await settled(page, 1);
    await page.getByRole('button', { name: 'Visit Birch DM', exact: true }).click();
    await page.getByRole('heading', { name: 'Nori Reed', exact: true }).waitFor();
    await page.getByRole('combobox').selectOption('mentions');
    await release(page, 0);
    await settled(page, 2);
    assert.deepEqual(await page.evaluate(() => { const s = (window as any).__snapshot()[0]; return [s.notification_level, s.is_muted]; }), ['all', false], 'Cedar\'s All messages is saved');
    // The list asked for before that save lands now, while Birch's save is still on its way.
    await page.evaluate(() => (window as any).__fixture.heldGets[0]());
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
    await page.evaluate(() => { (window as any).__fixture.offline = true; });
    await release(page, 1);
    await page.waitForFunction(() => (window as any).__refreshFailed === true);
    await page.getByRole('button', { name: 'Visit Cedar', exact: true }).click();
    await page.getByRole('heading', { name: 'cedar-room', exact: true }).waitFor();
    await waitLevel(page, 'all');
    assert.equal(await page.getByRole('combobox').getAttribute('aria-label'), 'Space alerts: All messages');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
