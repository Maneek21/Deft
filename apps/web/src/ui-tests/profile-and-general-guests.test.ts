/**
 * The real Profile and People pages, with only the network, session and address replaced:
 * - saving the profile sends what the person changed, and nothing else;
 * - owners and admins decide once about the guests in the general room.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { Window } = createRequire(path.join(web, '../../packages/doc-schema/package.json'))('happy-dom');
const src = (relative: string) => path.join(web, 'src', relative);

type Body = Record<string, any>;
type Call = { method: string; path: string; body?: Body };
type Answer = { status?: number; body?: unknown } | undefined;

const bundles = new Map<string, Promise<string>>();
function bundle(page: string): Promise<string> {
  if (!bundles.has(page)) bundles.set(page, build({
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import Page from ${JSON.stringify(src(page))};
        window.__root = createRoot(document.getElementById('root'));
        window.__root.render(createElement(Page));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, outdir: 'out', platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: { 'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'), '@': path.join(web, 'src') },
    plugins: [{
      name: 'boundaries',
      setup(b: any) {
        b.onResolve({ filter: /^@\/lib\/auth-context$/ }, () => ({ path: 'session', namespace: 'session' }));
        b.onLoad({ filter: /.*/, namespace: 'session' }, () => ({ loader: 'js', resolveDir: web, contents: `
          import { useSyncExternalStore } from 'react';
          const listeners = new Set();
          window.__account = (user) => { window.__user = user; listeners.forEach((listener) => listener()); };
          export function useAuth() {
            const user = useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, () => window.__user);
            return { user, org: { id: 'o1', name: 'Northwind', slug: 'northwind', defty_user_id: 'u-defty' }, paused: null, loading: false,
              sessionCacheScope: 'test', replaceUser: window.__account, refreshUser: async () => window.__account(window.__me()),
              logout: async () => {}, sessionTicket: () => ({ generation: 0, identity: null }), adoptSession: () => true };
          }` }));
        b.onResolve({ filter: /^@\/lib\/api$/ }, () => ({ path: 'api', namespace: 'api' }));
        b.onLoad({ filter: /.*/, namespace: 'api' }, () => ({ loader: 'js', resolveDir: web, contents: `
          export * from ${JSON.stringify(src('lib/api.ts'))};
          const send = async (method, path, body) => {
            const reply = window.__api(method, path, body);
            const status = reply.status ?? 200;
            return { ok: status < 300, status, json: async () => reply.body, text: async () => JSON.stringify(reply.body) };
          };
          export const api = {
            get: (path) => send('GET', path), post: (path, body) => send('POST', path, body), patch: (path, body) => send('PATCH', path, body),
            put: (path, body) => send('PUT', path, body), delete: (path, body) => send('DELETE', path, body), getAccessToken: () => null,
          };` }));
      },
    }],
  }).then((result: any) => result.outputFiles.find((output: { path: string }) => !output.path.endsWith('.css')).text));
  return bundles.get(page)!;
}

async function show(t: TestContext, page: string, options: { user: Body; api: (method: string, path: string, body?: Body) => Answer; me?: () => Body }) {
  const code = await bundle(page);
  const window = new Window({ url: 'http://127.0.0.1/settings', settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  window.document.body.innerHTML = '<div id="root"></div>';
  const calls: Call[] = [];
  window.__user = options.user;
  window.__me = () => (options.me?.() ?? options.user);
  window.__api = (method: string, full: string, body?: Body) => {
    const bare = full.split('?')[0]!;
    calls.push({ method, path: bare, body: body && JSON.parse(JSON.stringify(body)) }); // the page has its own Object
    return options.api(method, bare, body) ?? { body: [] };
  };
  window.console.error = () => {};
  window.console.timeStamp = () => {};
  window.eval(code);
  t.after(async () => { window.__root?.unmount(); await window.happyDOM.close(); });
  const { document } = window;
  const text = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');
  const until = async <T>(what: string, look: () => T | null | undefined | false): Promise<T> => {
    for (const started = Date.now(); ;) {
      const found = look();
      if (found) return found;
      assert.ok(Date.now() - started < 10_000, `${what}\n${text().slice(0, 800)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const button = (name: string): any => [...document.querySelectorAll('button')]
    .find((each: any) => (each.getAttribute('aria-label') ?? each.textContent ?? '').replace(/\s+/g, ' ').trim() === name);
  const click = async (name: string) => { (await until(`a button named ${name}`, () => { const found = button(name); return found && !found.disabled && found; })).click(); };
  const field = (label: string): any => [...document.querySelectorAll('label')].find((each: any) => each.querySelector('span')?.textContent.trim().startsWith(label))
    ?.querySelector('input, textarea, select');
  const type = (label: string, value: string) => {
    const input = field(label);
    const proto = input.tagName === 'SELECT' ? window.HTMLSelectElement : input.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement : window.HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new window.Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };
  const saves = () => calls.filter((call) => call.method !== 'GET' && !call.path.includes('push'));
  return { document, window, calls, saves, until, button, click, field, type, text };
}

// ── Profile ─────────────────────────────────────────────────────

const later = new Date(Date.now() + 3_600_000).toISOString();
const LUNCH = { status_emoji: '🍜', status_text: 'Lunch', status_expires_at: later };

/** A small stand-in for the account on the server: it changes only what it is sent, as the API does. */
async function profile(t: TestContext, start: Body = {}) {
  const account: Body = {
    id: 'u-me', name: 'Priya Raman', email: 'priya@example.test', role: 'member', avatar_url: null, title: 'Buyer', profile_summary: null,
    expertise_tags: ['pricing'], timezone: 'UTC', status_emoji: null, status_text: null, status_expires_at: null, show_read_receipts: true,
    notification_keywords: ['launch'],
    notification_preferences: { keywords: ['launch'], channels: { chat: true, tasks: true, approvals: true, calendar: true, agents: true } }, ...start,
  };
  const page = await show(t, 'app/(app)/settings/profile/page.tsx', {
    user: { ...account },
    me: () => ({ ...account }),
    api: (method, at, body = {}) => {
      if (at === '/api/auth/me' && method === 'PATCH') {
        const { notification_preferences: preferences, ...rest } = body;
        Object.assign(account, rest);
        if (preferences) account.notification_preferences = { ...account.notification_preferences, channels: { ...account.notification_preferences.channels, ...preferences.channels } };
        return { body: { user: { ...account } } };
      }
      if (at === '/api/users/status') {
        if (method === 'DELETE') Object.assign(account, { status_emoji: null, status_text: null, status_expires_at: null });
        else {
          if ('emoji' in body) account.status_emoji = body.emoji;
          if ('text' in body) account.status_text = body.text;
          if ('expires_at' in body) account.status_expires_at = body.expires_at;
        }
        return { body: { success: true } };
      }
      if (at === '/api/users/dnd') { Object.assign(account, { status_emoji: '🌙', status_text: 'Do Not Disturb', status_expires_at: null }); return { body: { success: true } }; }
      return undefined;
    },
  });
  await page.until('the form', () => page.field('Name')?.value === account.name);
  const save = async () => { await page.click('Save profile & preferences'); await page.until('it is saved', () => page.text().includes('Profile saved')); };
  return { ...page, account, save, status: () => [account.status_emoji, account.status_text, account.status_expires_at] };
}

test('a status set in another window after the page was opened stays, with its end time', async (t) => {
  const page = await profile(t);
  Object.assign(page.account, LUNCH);
  page.type('Title', 'Lead buyer');
  await page.save();
  assert.deepEqual(page.saves(), [{ method: 'PATCH', path: '/api/auth/me', body: { title: 'Lead buyer' } }]);
  assert.deepEqual(page.status(), ['🍜', 'Lunch', later]);
  await page.until('the form shows it', () => page.field('Status text').value === 'Lunch');
});

test('Do Not Disturb turned on elsewhere, or with the button here, stays', async (t) => {
  const elsewhere = await profile(t);
  Object.assign(elsewhere.account, { status_emoji: '🌙', status_text: 'Do Not Disturb' });
  elsewhere.type('Name', 'Priya R.');
  await elsewhere.save();
  assert.deepEqual(elsewhere.status(), ['🌙', 'Do Not Disturb', null]);

  const here = await profile(t);
  await here.click('Set DND');
  await here.until('it is on', () => here.text().includes('DND enabled'));
  here.type('Title', 'Lead buyer');
  await here.save();
  assert.deepEqual(here.saves().map((call) => call.path), ['/api/users/dnd', '/api/auth/me']);
  assert.deepEqual(here.status(), ['🌙', 'Do Not Disturb', null]);
});

test('a status is cleared by emptying its fields, and by the button', async (t) => {
  const page = await profile(t, LUNCH);
  assert.equal(page.field('Status text').value, 'Lunch');
  page.type('Status marker', '');
  page.type('Status text', '');
  await page.save();
  assert.deepEqual(page.saves(), [{ method: 'PATCH', path: '/api/users/status', body: { emoji: null, text: null } }]);

  const other = await profile(t, LUNCH);
  await other.click('Clear status');
  await other.until('it is cleared', () => other.text().includes('Status cleared') && other.field('Status text').value === '');
  other.type('Title', 'Lead buyer');
  await other.save();
  assert.deepEqual(other.status(), [null, null, null]);
});

test('a status typed here is saved; one that is over is not shown', async (t) => {
  const page = await profile(t, { ...LUNCH, status_expires_at: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual([page.field('Status marker').value, page.field('Status text').value], ['', '']);
  page.type('Status text', 'In the field');
  await page.save();
  assert.deepEqual(page.saves(), [{ method: 'PATCH', path: '/api/users/status', body: { text: 'In the field' } }]);
});

test('photo, time zone and notification choices set in another window stay', async (t) => {
  const page = await profile(t);
  Object.assign(page.account, { avatar_url: '/avatars/avatar-08-elf.png', timezone: 'Asia/Tokyo', show_read_receipts: false, notification_keywords: ['harvest'] });
  page.account.notification_preferences = { keywords: ['harvest'], channels: { ...page.account.notification_preferences.channels, chat: false } };
  page.field('Tasks').click();
  await page.save();
  assert.deepEqual(page.saves(), [{ method: 'PATCH', path: '/api/auth/me', body: { notification_preferences: { channels: { tasks: false } } } }]);
  assert.deepEqual(page.account.notification_preferences, { keywords: ['harvest'], channels: { chat: false, tasks: false, approvals: true, calendar: true, agents: true } });
  // The form shows the other window's choices now, and does not send them back.
  await page.until('the form follows', () => page.field('Timezone').value === 'Asia/Tokyo' && !page.field('Chat').checked && page.field('Keyword alerts').value === 'harvest');
  await page.save();
  assert.equal(page.saves().length, 1, 'with nothing changed, nothing is sent');
});

test('news of the account does not take away what the person is typing', async (t) => {
  const page = await profile(t);
  page.type('Title', 'Lead buyer');
  page.window.__account({ ...page.account, title: 'Buyer', timezone: 'Asia/Tokyo', ...LUNCH });
  await page.until('the status shows', () => page.field('Status text').value === 'Lunch');
  assert.equal(page.field('Title').value, 'Lead buyer');
});

// ── People ──────────────────────────────────────────────────────

const GUESTS = [{ id: 'g-ana', name: 'Ana Costa', avatar_url: null }, { id: 'g-ben', name: 'Ben Ito', avatar_url: null }, { id: 'g-cleo', name: 'Cleo Marsh', avatar_url: null }];

async function people(t: TestContext, options: { role?: string; guests?: typeof GUESTS; canRemove?: boolean; refuse?: boolean } = {}) {
  let guests = options.guests ?? GUESTS;
  const page = await show(t, 'app/(app)/settings/members/page.tsx', {
    user: { id: 'u-me', name: 'Olga Berg', email: 'olga@example.test', role: options.role ?? 'owner', avatar_url: null, timezone: 'UTC' },
    api: (method, at, body) => {
      if (at === '/api/members/directory') return { body: { members: [], invites: [], summary: { active: 1, pending: 0, inactive: 0, agents: 0 } } };
      if (at === '/api/members/seats') return { body: { hosted: false } };
      if (at === '/api/members/general-guests') {
        return { body: guests.length ? { room: { id: 'r1', name: 'general' }, guests, can_remove: options.canRemove ?? true, remover_name: options.canRemove === false ? 'Olga Berg' : null }
          : { room: null, guests: [], can_remove: false, remover_name: null } };
      }
      if (options.refuse && method !== 'GET') return { status: 403, body: { error: 'Forbidden', code: 'FORBIDDEN' } };
      if (at === '/api/members/general-guests/keep') { guests = guests.filter((guest) => !body!.guest_ids.includes(guest.id)); return { body: { success: true } }; }
      if (method === 'DELETE') { guests = guests.filter((guest) => !at.endsWith(guest.id)); return { body: { success: true } }; }
      return undefined;
    },
  });
  await page.until('the page', () => page.calls.some((call) => call.path === '/api/members/directory'));
  return page;
}

test('one guest is removed after a question, and the notice goes on without them', async (t) => {
  const page = await people(t);
  await page.until('the notice', () => page.text().includes('3 guests can read #general'));
  await page.click('Remove Ben Ito from #general');
  const dialog: any = await page.until('a question', () => page.document.querySelector('[role="dialog"], [role="alertdialog"]'));
  assert.match(dialog.textContent, /Ben Ito/);
  assert.deepEqual(page.saves(), []);
  await page.click('Remove');
  await page.until('two are left', () => page.text().includes('2 guests can read #general'));
  assert.deepEqual(page.saves().map((call) => [call.method, call.path]), [['DELETE', '/api/spaces/r1/members/g-ben']]);
  await page.until('it is said', () => page.document.querySelector('[role="status"]')?.textContent === 'Ben Ito was removed from #general.');
  assert.ok(!page.button('Remove Ben Ito from #general'));
});

test('Keep all sends the people who were shown, and the notice is gone', async (t) => {
  const page = await people(t);
  await page.click('Keep all');
  await page.until('it is gone', () => !page.text().includes('can read #general'));
  assert.deepEqual(page.saves(), [{ method: 'POST', path: '/api/members/general-guests/keep', body: { room_id: 'r1', guest_ids: ['g-ana', 'g-ben', 'g-cleo'] } }]);
});

test('someone who cannot remove people from the room reads who can, and may keep them', async (t) => {
  const page = await people(t, { role: 'admin', canRemove: false, guests: GUESTS.slice(0, 1) });
  await page.until('the notice', () => page.text().includes('1 guest can read #general'));
  assert.match(page.text(), /Only Olga Berg can remove people from it\./);
  assert.ok(!page.button('Remove Ana Costa from #general'));
  assert.ok(page.button('Keep all'));
});

test('a refusal is said, and nothing looks done', async (t) => {
  const page = await people(t, { refuse: true });
  await page.click('Keep all');
  await page.until('the reason', () => page.document.querySelector('[role="alert"]')?.textContent.includes('Forbidden'));
  assert.match(page.text(), /3 guests can read #general/);
});

test('no such guests: no notice; a member never asks', async (t) => {
  const quiet = await people(t, { guests: [] });
  await quiet.until('it asked', () => quiet.calls.some((call) => call.path === '/api/members/general-guests'));
  assert.doesNotMatch(quiet.text(), /can read/);
  const member = await people(t, { role: 'member' });
  assert.ok(!member.calls.some((call) => call.path === '/api/members/general-guests'));
});
