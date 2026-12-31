import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { formatUsageDay, outcomesText, type WorkspaceUsage } from '../lib/agent-usage';
import { getSettingsNavGroups } from '../lib/settings-navigation';

// Settings → Usage, and the same numbers on an agent's own page, mounted in
// Chromium inside the real AuthProvider.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const TOKEN = `header.${Buffer.from(JSON.stringify({ id: 'viewer', org_id: 'org', sid: 's', jti: 'j' })).toString('base64url')}.signature`;
const none = { actions: 0, waited: 0, refused: 0, failed: 0 };
const agent = (id: string, name: string, extra: object = {}) => ({
  id, name, avatar_url: null, personal: false, state: null, owner_only: false, today: { actions: 4, limit: 50 },
  last_7_days: { actions: 1, waited: 0, refused: 0, failed: 0 }, last_30_days: { actions: 1240, waited: 12, refused: 3, failed: 1 },
  last_active_at: new Date(Date.now() - 5 * 60_000).toISOString(), ...extra,
});
const days = Array.from({ length: 30 }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 24 + i)).toISOString().slice(0, 10), answers: 0, tokens_in: 0, tokens_out: 0 }));
days[29] = { ...days[29]!, answers: 3, tokens_in: 12_000, tokens_out: 900 };
days[10] = { ...days[10]!, answers: 1, tokens_in: 4_000, tokens_out: 100 };
const USAGE = {
  resets_at: '2026-12-24T00:00:00Z',
  agents: [
    agent('a', 'Atlas'),
    agent('b', 'Dana’s Claude', { personal: true, last_7_days: null, last_30_days: null }),
    agent('c', 'Guarded', { owner_only: true, today: null, last_7_days: null, last_30_days: null, last_active_at: null, state: 'paused' }),
    agent('d', 'New', { today: { actions: 50, limit: 50 }, last_7_days: none, last_30_days: none, last_active_at: null }),
  ],
  defty: { timezone: 'America/New_York', days, models: [{ model: 'claude-test', answers: 4, tokens_in: 16_000, tokens_out: 1_000 }] },
} as unknown as WorkspaceUsage;

let browser: any;
let built: { js: string; css: string };

before(async () => {
  const at = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from ${at('lib/auth-context.tsx')};
import Page from ${at('app/(app)/settings/usage/page.tsx')};
import { AgentUsageNumbers } from ${at('components/agent-usage-numbers.tsx')};
window.__deftTestParams = {};
const view = location.pathname === '/agent' ? createElement(AgentUsageNumbers, { id: 'a' }) : createElement(Page);
// As in the app's layout: nothing is drawn before the person, and with them the time zone, is known.
const SignedIn = () => (useAuth().user ? view : null);
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(SignedIn)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({
          contents: "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
          loader: 'js', resolveDir: web,
        }));
      },
    }],
  });
  built = { js: result.outputFiles[0].text, css: await appStyles(['src/app/(app)/settings', 'src/components/controls']) };
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

/** `address` as `role`; each request for the numbers gets the next answer (a number is a status), the last one again after that. */
async function open(role: string, answers: unknown[], { address = '/settings/usage', width = 1440 } = {}) {
  const tab = await browser.newPage({ viewport: { width, height: 900 } });
  tab.setDefaultTimeout(6000);
  const seen = { requests: 0 };
  await tab.route('**/*', (route: any) => {
    const { pathname } = new URL(route.request().url());
    const send = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (pathname === address) return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css: built.css }) });
    if (pathname === '/api/auth/me') return send({ user: { id: 'viewer', name: 'V', email: 'v@example.test', timezone: 'America/New_York', role }, org: { id: 'org', name: 'Org', slug: 'org' } });
    if (pathname === '/api/usage' || pathname === '/api/agent-employees/a/usage') {
      const answer = answers[Math.min(seen.requests, answers.length - 1)];
      seen.requests += 1;
      return typeof answer === 'number' ? send({ error: 'x', code: 'X' }, answer) : send(answer);
    }
    return route.abort();
  });
  await tab.goto(`${ORIGIN}${address}`);
  await tab.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); localStorage.setItem('deft-refresh-token', token); }, TOKEN);
  await tab.addScriptTag({ content: built.js });
  return { tab, seen };
}
const textOf = async (place: any): Promise<string> => (await place.innerText()).replace(/\s+/g, ' ');

test('the words for what came of the actions, and for a day', () => {
  assert.equal(outcomesText({ actions: 9, waited: 1200, refused: 1, failed: 0 }), '1,200 waited for approval, 1 refused');
  assert.equal(outcomesText(none), '');
  assert.equal(formatUsageDay('2026-12-05'), 'Dec 5');
});

test('Usage is under Agents & AI, for owners and admins only', () => {
  const has = (role: 'owner' | 'admin' | 'member' | 'guest') => getSettingsNavGroups(role)
    .some((group) => group.label === 'Agents & AI' && group.items.some((item) => item.href === '/settings/usage'));
  assert.deepEqual([has('owner'), has('admin'), has('member'), has('guest')], [true, true, false, false]);
});

test('a member and a guest are told who can see the page, and nothing is asked for', async () => {
  for (const role of ['member', 'guest']) {
    const { tab, seen } = await open(role, [USAGE]);
    await tab.getByText('Only workspace owners and admins can see this page.').waitFor();
    await tab.waitForTimeout(200);
    assert.equal(seen.requests, 0, role);
    await tab.close();
  }
});

test('each agent with its counts, whose plan it runs on, and the reset in the reader’s own time', async () => {
  const { tab } = await open('admin', [USAGE]);
  const row = (name: string) => tab.getByRole('listitem').filter({ has: tab.getByRole('heading', { name }) });
  await row('Atlas').waitFor();
  const atlas = await textOf(row('Atlas'));
  for (const part of ['Runs on its owner’s plan.', 'Today 4 of 50 actions', 'Last 7 days 1 action ', 'Last 30 days 1,240 actions 12 waited for approval, 3 refused, 1 failed', 'Last active 5m ago']) {
    assert.ok(atlas.includes(part), `${part} in: ${atlas}`);
  }
  const personal = await textOf(row('Dana’s Claude'));
  assert.match(personal, /A member’s own agent\..*Today 4 of 50 actions.*Last seen 5m ago/);
  assert.doesNotMatch(personal, /7 days|30 days|Last active/);
  assert.match(await textOf(row('Guarded')), /Paused.*Only the workspace owner can see its usage\./);
  assert.match(await textOf(row('New')), /Today 50 of 50 actions Daily limit reached .*Last 30 days 0 actions Last active Never/);
  const text = await textOf(tab.locator('#root'));
  assert.ok(text.includes('The daily count starts again at 7:00 PM EST.'), text);
  assert.doesNotMatch(text, /\$|cost|budget|price/i);
  await tab.close();
});

test('Defty: totals, a table with every day, by model; pointing at a day shows that day', async () => {
  const { tab } = await open('owner', [USAGE]);
  const defty = tab.getByRole('region', { name: 'Defty' });
  await defty.waitFor();
  assert.match(await textOf(defty), /Answers in chat only, in the last 30 days\. Answers 4 .*Tokens in 16,000 .*Tokens out 1,000 .*America\/New York/);
  const models = defty.getByRole('table', { name: 'Defty’s answers and tokens for each model' });
  assert.equal(await textOf(models.getByRole('row').nth(1)), 'claude-test 4 16,000 1,000');
  const table = defty.getByRole('table', { name: 'Defty’s answers and tokens for each day' });
  assert.equal(await table.count(), 0, 'closed at first');
  await tab.keyboard.press('Tab');
  await tab.keyboard.press('Enter');
  await table.waitFor();
  assert.equal(await table.getByRole('row').count(), 31);
  // Placed against the document instead, the hidden captions would stretch it below the page that scrolls.
  assert.deepEqual(await tab.evaluate(() => [...document.querySelectorAll('caption')].map((each) => (each as HTMLElement).offsetParent?.tagName)), ['SECTION', 'SECTION']);
  assert.equal(await textOf(table.getByRole('row').nth(1)), 'Dec 23 3 12,000 900', 'newest first');
  await defty.locator('[data-usage-chart="answers"] .items-stretch > div').nth(10).hover();
  assert.match(await textOf(defty), /Answers on Dec 4 1 .*Tokens in on Dec 4 4,000 .*Tokens out on Dec 4 100 /);
  await tab.close();
});

test('a screen reader gets the three totals, and not the drawn bars', async () => {
  const { tab } = await open('owner', [USAGE]);
  const defty = tab.getByRole('region', { name: 'Defty' });
  await defty.waitFor();
  const read: string = await defty.ariaSnapshot();
  for (const [label, total] of [['Answers', '4'], ['Tokens in', '16,000'], ['Tokens out', '1,000']]) {
    assert.match(read, new RegExp(`term: ${label}\\s+- definition: "?${total}"?`), read);
  }
  assert.equal(await defty.locator('[data-usage-chart] .items-stretch').evaluateAll((bars: Element[]) => bars.filter((bar) => bar.closest('[aria-hidden="true"]')).length), 3);
  await tab.close();
});

test('somebody who may no longer see the page is told so, also after it was open', async () => {
  for (const answers of [[403], [USAGE, 403]]) {
    const { tab, seen } = await open('admin', answers);
    if (answers.length > 1) {
      await tab.getByRole('heading', { name: 'Atlas' }).waitFor();
      await tab.waitForTimeout(5200); // SWR asks again on focus at most every 5 seconds.
      await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
    }
    await tab.getByRole('alert').getByText('You can no longer see this.', { exact: true }).waitFor();
    assert.equal(await tab.getByRole('button', { name: 'Try again' }).count(), 0);
    assert.equal(await tab.getByRole('heading', { name: 'Atlas' }).count(), 0);
    assert.ok(seen.requests >= answers.length);
    await tab.close();
  }
});

test('tables with eight-digit numbers stay inside their card on a phone, and the keyboard can scroll them', async () => {
  const large = { answers: 12_345_678, tokens_in: 87_654_321, tokens_out: 98_765_432 };
  const { tab } = await open('owner', [{ ...USAGE, defty: { ...USAGE.defty, days: days.map((day) => ({ ...day, ...large })), models: [{ model: 'claude-test-4-5-20250929', ...large }] } }], { width: 390 });
  await tab.locator('summary').click();
  for (const name of ['Defty’s answers and tokens for each day', 'Defty’s answers and tokens for each model']) {
    const table = tab.getByRole('table', { name });
    const state = await table.evaluate((el: HTMLElement) => {
      const box = el.parentElement!;
      const card = el.closest('section')!.getBoundingClientRect();
      const cut = [...el.querySelectorAll('td, th')].filter((cell) => cell.scrollWidth > cell.clientWidth).length;
      const first = el.querySelector('tbody th')!.getBoundingClientRect();
      return { inside: box.getBoundingClientRect().right <= card.right, scrolls: getComputedStyle(box).overflowX, cut, tab: box.tabIndex, firstWidth: first.width };
    });
    assert.deepEqual({ ...state, firstWidth: 0 }, { inside: true, scrolls: 'auto', cut: 0, tab: 0, firstWidth: 0 }, name);
    assert.ok(state.firstWidth >= 96, `its first column can be read: ${state.firstWidth}`);
  }
  assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth), 390);
  await tab.close();
});

test('nothing yet, a failed load that can be tried again, and no sideways scrolling on a phone', async () => {
  const empty = await open('owner', [{ ...USAGE, agents: [], defty: { ...USAGE.defty, days: days.map((day) => ({ ...day, answers: 0 })), models: [] } }]);
  await empty.tab.getByText('No connected agents yet.').waitFor();
  await empty.tab.getByText('No answers yet.').waitFor();
  await empty.tab.close();
  const failed = await open('owner', [500, USAGE], { width: 390 });
  await failed.tab.getByRole('alert').getByText('Could not load the usage.').waitFor();
  await failed.tab.getByRole('button', { name: 'Try again' }).click();
  await failed.tab.getByRole('heading', { name: 'Atlas' }).waitFor();
  await failed.tab.locator('summary').click();
  assert.equal(await failed.tab.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.equal(await failed.tab.evaluate(() => [...document.querySelectorAll('section')].filter((el) => el.scrollWidth > el.clientWidth).length), 0);
  await failed.tab.close();
});

test('an agent’s own page: its numbers, nothing for somebody they are not for, and a retry', async () => {
  const own = await open('member', [{ agent: USAGE.agents[0], resets_at: USAGE.resets_at }], { address: '/agent' });
  await own.tab.locator('[data-agent-usage]').waitFor();
  assert.match(await textOf(own.tab.locator('#root')), /Last 7 days 1 action Last 30 days 1,240 actions 12 waited for approval, 3 refused, 1 failed Last active 5m ago The daily count starts again at 7:00 PM EST\. Runs on its owner’s plan\./);
  await own.tab.close();
  const refused = await open('member', [403], { address: '/agent' });
  await refused.tab.waitForTimeout(500);
  assert.equal(await textOf(refused.tab.locator('#root')), '');
  await refused.tab.close();
  const broken = await open('member', [500, { agent: USAGE.agents[0], resets_at: USAGE.resets_at }], { address: '/agent' });
  await broken.tab.getByRole('button', { name: 'Try again' }).click();
  await broken.tab.locator('[data-agent-usage]').waitFor();
  await broken.tab.close();
});
