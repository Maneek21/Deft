/**
 * What the settled-note mounted tests share (170, piece 31): the real chat
 * code bundled with the repo's mounted boundaries (api, socket, session with
 * Defty's id, no message box), drawn in a happy-dom window.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');
export const file = (relative: string) => JSON.stringify(path.join(web, relative));

export const QUEUED = 'Queued for Forge. Their runtime is offline; Deft will deliver this when it reconnects.';
export const SETTLED = 'Delivered to Forge.';
export const at = (minute: number) => new Date(Date.UTC(2026, 11, 16, 9, minute)).toISOString();
export const NOTE_META = { kind: 'system_note', subtype: 'byoa_mention_received', agent_employee_id: 'e-forge', delivery_state: 'queued' };

export function row(space: string, id: string, userId: string, name: string, kind: string, minute: number, content: string,
  metadata: object | null = null, parentId: string | null = null) {
  return {
    id, space_id: space, user_id: userId, user_name: name, user_avatar: null, user_kind: kind, content, is_deleted: false, is_pinned: false,
    edited_at: null, created_at: at(minute), reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], files: [], parent_id: parentId, metadata,
  };
}
export const human = (id: string, name: string) => ({ id, name, kind: 'human', email: `${id}@example.test`, avatar_url: null, role: 'member' });
export const agent = (id: string, name: string) => ({ ...human(id, name), kind: 'agent' });
export const ONE_AGENT = [human('u-priya', 'Priya Shah'), agent('u-forge', 'Forge')];
export const TWO_AGENTS = [...ONE_AGENT, agent('u-flint', 'Flint')];

/** The session and token the chat listens with, as in chat-senders.test.ts. */
export const SESSION = `
import { api } from '@/lib/api';
const token = 'h.' + btoa(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 'test' })) + '.s';
api.getAccessToken = () => token;
localStorage.setItem('deft-access-token', token);
export const chatContext = (spaces, extra = {}) => ({ spaces, activeSpaceId: spaces[0].id, setActiveSpaceId() {}, syncActiveSpaceIdFromUrl() {},
  presence: new Map(), threadMessage: null, setThreadMessage() {}, unreadCounts: new Map(), mentionCounts: new Map(), markSpaceRead() {},
  refreshSpaces() {}, orgMembers: [], openDmWith: async () => false, huddleBusy: false, huddleError: null, clearHuddleError() {},
  activeHuddles: new Map(), ...extra });
`;

export async function bundle(entry: string): Promise<string> {
  const result = await build({
    stdin: { contents: entry, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@': path.join(web, 'src'),
    },
    plugins: [{
      name: 'boundaries',
      setup(b: any) {
        b.onResolve({ filter: /^settled-session$/ }, () => ({ path: 'settled-session', namespace: 'settled-session' }));
        b.onLoad({ filter: /.*/, namespace: 'settled-session' }, () => ({ loader: 'js', resolveDir: web, contents: SESSION }));
        // The session knows Defty's user id, as GET /api/auth/me says it.
        b.onResolve({ filter: /^@\/lib\/auth-context$/ }, () => ({ path: 'session', namespace: 'session' }));
        b.onLoad({ filter: /.*/, namespace: 'session' }, () => ({ loader: 'tsx', resolveDir: web, contents: `
          import { useAuth as base } from ${file('test/mounted/deft-auth.tsx')};
          export * from ${file('test/mounted/deft-auth.tsx')};
          const value = base();
          const session = { ...value, org: { ...value.org, defty_user_id: 'u-defty' } };
          export function useAuth() { return session; }` }));
        // The message box is not under test, and needs a real browser.
        b.onResolve({ filter: /^\.\/rich-composer$/ }, () => ({ path: 'composer', namespace: 'composer' }));
        b.onLoad({ filter: /.*/, namespace: 'composer' }, () => ({ loader: 'js', contents: 'export const RichComposer = () => null; export const SCHEDULE_WITH_DOCUMENTS = "";' }));
      },
    }],
  });
  return result.outputFiles.find((output: { path: string }) => !output.path.endsWith('.css')).text;
}

export type Mounted = { window: any; document: any; problems: string[]; close: () => Promise<void> };

/** A window at `url` with the API answers `answer` gives (undefined: the mounted defaults), running `code`. */
export function mount(code: string, url: string, globals: Record<string, unknown>, answer: (method: string, bare: string, full: string) => unknown,
  windowProps: Record<string, unknown> = {}): Mounted {
  const window = new Window({ url, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  window.document.body.innerHTML = '<div id="root"></div>';
  // Set before the page's script runs (e.g. `__deftTestUser`, which test/mounted/deft-auth.tsx reads).
  Object.assign(window, windowProps);
  window.__settled = { ...globals };
  window.__deftApiOverride = (method: string, bare: string, full: string) => {
    // The test's own answer first; approvals and agents are empty unless it says otherwise.
    const answered = answer(method, bare, full);
    if (answered !== undefined) return answered;
    if (bare === '/api/agent/actions/settled-by-space' || bare === '/api/agent/actions/pending-by-space') return { body: [] };
    if (bare === '/api/agent-employees') return { body: [] };
    return undefined;
  };
  const problems: string[] = [];
  window.addEventListener('error', (event: any) => problems.push(String(event.error?.stack ?? event.message).slice(0, 400)));
  window.console.error = (...args: unknown[]) => { problems.push(args.map(String).join(' ').slice(0, 400)); };
  window.console.timeStamp = () => {};
  window.eval(code);
  return { window, document: window.document, problems, close: async () => { window.__settled.root?.unmount(); await window.happyDOM.close(); } };
}

export async function until(mounted: Mounted, done: () => boolean, what: string) {
  const started = Date.now();
  while (!done()) {
    assert.ok(Date.now() - started < 15_000, `${what}: ${mounted.document.body.textContent.slice(0, 600)}\n${mounted.problems.join('\n')}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const calls = (mounted: Mounted, path: string) => (mounted.window.__deftApiCalls ?? []).filter((call: { path: string }) => call.path === path).length as number;
