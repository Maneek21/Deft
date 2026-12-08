import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Lane SECFIX: the real Task rules settings page inside the real AuthProvider,
// mounted in Chromium. A task rule acts on every task in the workspace, so only
// an owner or admin creates, changes or deletes one; the API refuses everyone
// else. The page therefore offers a member or a guest none of the write
// controls (no "New task rule", no Active/Paused switch, no Delete). They read
// the rules, whether each one is active, and one line saying who can change
// them. An owner and an admin keep every control.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const REASON = 'Only workspace owners and admins can create, change or delete task rules.';
const CREATE_HINT = 'Start with a small rule';

type Role = 'owner' | 'admin' | 'member' | 'guest';
type Rule = { id: string; name: string; is_active: boolean; to_status: string; kind: string };

const RULES: Rule[] = [
  { id: 'rule-1', name: 'Label finished work', is_active: true, to_status: 'done', kind: 'add_label' },
  { id: 'rule-2', name: 'Tell the lead about reviews', is_active: false, to_status: 'in_review', kind: 'notify' },
];

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} });',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

let bundled: Promise<string> | undefined;
/** The page and the AuthProvider around it, bundled once for every test. */
function pageBundle(): Promise<string> {
  bundled ??= (async () => {
    const page = path.join(web, 'src/app/(app)/settings/workflows/page.tsx');
    const auth = path.join(web, 'src/lib/auth-context.tsx');
    const bundle = await build({
      stdin: {
        contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import TaskRulesPage from ${JSON.stringify(page)};
import { AuthProvider } from ${JSON.stringify(auth)};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(TaskRulesPage)));`,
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
        'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"',
      },
      plugins: [{
        name: 'next-stubs',
        setup(b: any) {
          b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
          b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
        },
      }],
    });
    return bundle.outputFiles[0].text as string;
  })();
  return bundled;
}

type View = {
  /** The rule names listed. */
  names: string[];
  /** How many of each write control the page offers. */
  newRule: number;
  switches: number;
  deletes: number;
  /** Each rule's state as it reads, in order, whatever element shows it. */
  states: string[];
  /** How many times the page says who can change the rules. */
  reason: number;
  text: string;
  /** Every request that would change a rule: "METHOD path body". */
  writes: string[];
};

/**
 * The Task rules page as `role` sees it, with `rules` as the workspace's
 * rules. `act` runs on the loaded page before it is read.
 */
async function rulesPage(role: Role, rules: Rule[], act?: (tab: any) => Promise<void>): Promise<View> {
  const script = await pageBundle();
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const tab = await browser.newPage();
    tab.setDefaultTimeout(6000);
    const writes: string[] = [];
    await tab.route('**/*', (route: any) => {
      const request = route.request();
      const url = new URL(request.url());
      const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== 'http://127.0.0.1') return route.abort();
      if (url.pathname === '/settings/workflows') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      if (url.pathname === '/api/auth/me') {
        return json({ user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role }, org: { id: 'org', name: 'Org', slug: 'org' } });
      }
      if (url.pathname === '/api/workflows' && request.method() === 'GET') {
        return json(rules.map((rule) => ({
          id: rule.id, name: rule.name, is_active: rule.is_active, created_at: '2026-12-01T09:00:00.000Z',
          trigger_type: 'task.status_changed', trigger_config: { to_status: rule.to_status },
          action_type: rule.kind, action_config: { kind: rule.kind },
        })));
      }
      if (url.pathname.startsWith('/api/workflows')) {
        writes.push(`${request.method()} ${url.pathname} ${request.postData() ?? ''}`.trim());
        return json({ ok: true });
      }
      if (url.pathname === '/api/tasks/labels') return json([]);
      if (url.pathname === '/api/members') return json([]);
      return route.abort();
    });
    await tab.goto('http://127.0.0.1/settings/workflows');
    await tab.evaluate((access: string) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', access);
    }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
    const session = tab.waitForResponse((response: any) => new URL(response.url()).pathname === '/api/auth/me');
    await tab.addScriptTag({ content: script });

    // The rules are listed (or the page says there are none) and the session is read.
    await tab.getByText(rules[0]?.name ?? 'No task rules yet.').first().waitFor();
    await session;
    // The page settles once it knows the role: it offers the controls or says
    // why not. A page that does neither is read as it stands, and the checks fail.
    await tab.waitForFunction((reason: string) => {
      const text = document.body.innerText;
      return text.includes('New task rule') || text.includes(reason);
    }, REASON, { timeout: 3000 }).catch(() => undefined);
    if (act) await act(tab);

    const names: string[] = [];
    for (const rule of rules) {
      if (await tab.getByText(rule.name, { exact: true }).count() > 0) names.push(rule.name);
    }
    return {
      names,
      newRule: await tab.getByRole('button', { name: 'New task rule' }).count(),
      switches: await tab.getByRole('button', { name: /^(Active|Paused)$/ }).count(),
      deletes: await tab.locator('button[title="Delete"]').count(),
      states: (await tab.getByText(/^(Active|Paused)$/).allTextContents()).map((state: string) => state.trim()),
      reason: await tab.getByText(REASON, { exact: true }).count(),
      text: await tab.evaluate(() => document.body.innerText),
      writes,
    };
  } finally {
    await browser.close();
  }
}

test('mounted SECFIX: a member reads the task rules and is offered no write control', async () => {
  const seen = await rulesPage('member', RULES);
  assert.deepEqual(seen.names, RULES.map((rule) => rule.name), 'both rules are listed');
  assert.equal(seen.newRule, 0, 'no New task rule');
  assert.equal(seen.switches, 0, 'no Active/Paused switch');
  assert.equal(seen.deletes, 0, 'no Delete');
  assert.deepEqual(seen.states, ['Active', 'Paused'], 'each rule still reads as active or paused');
  assert.equal(seen.reason, 1, 'the page says who can change the rules, once');
  assert.deepEqual(seen.writes, []);
});

test('mounted SECFIX: a member or a guest with no rules to read is not invited to create one', async () => {
  for (const role of ['member', 'guest'] as const) {
    // The API sends a guest no rules; a member may simply have none yet.
    const seen = await rulesPage(role, []);
    assert.equal(seen.newRule, 0, `${role}: no New task rule`);
    assert.equal(seen.switches + seen.deletes, 0, `${role}: no rule controls`);
    assert.equal(seen.reason, 1, `${role}: the page says who can change the rules`);
    assert.ok(seen.text.includes('No task rules yet.'), `${role}: the empty list reads as empty`);
    assert.equal(seen.text.includes(CREATE_HINT), false, `${role}: no hint to start a rule`);
  }
});

test('mounted SECFIX: an owner and an admin keep every task rule control, and the switch still pauses a rule', async () => {
  for (const role of ['owner', 'admin'] as const) {
    const seen = await rulesPage(role, RULES);
    assert.deepEqual(seen.names, RULES.map((rule) => rule.name), `${role}: both rules are listed`);
    assert.equal(seen.newRule, 1, `${role}: New task rule`);
    assert.equal(seen.switches, 2, `${role}: an Active/Paused switch for each rule`);
    assert.equal(seen.deletes, 2, `${role}: a Delete for each rule`);
    assert.deepEqual(seen.states, ['Active', 'Paused']);
    assert.equal(seen.reason, 0, `${role}: nothing says they cannot`);
  }
  const empty = await rulesPage('admin', []);
  assert.equal(empty.newRule, 1);
  assert.ok(empty.text.includes(CREATE_HINT), 'an admin with no rules is shown how to start');

  const paused = await rulesPage('admin', RULES, async (tab) => {
    const change = tab.waitForRequest((request: any) => request.method() === 'PATCH');
    await tab.getByRole('button', { name: 'Active', exact: true }).click();
    await change;
  });
  assert.deepEqual(paused.writes, ['PATCH /api/workflows/rule-1 {"is_active":false}']);
});
