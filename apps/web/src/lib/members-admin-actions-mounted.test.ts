import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The real Members settings page inside the real AuthProvider, mounted in
// Chromium, viewed by an admin who is not the owner. Only the owner manages a
// member who is an owner or admin, a person or an agent: for an admin agent
// and an admin person, an admin sees no Recovery link, role control or
// Remove. A member-level agent is managed by admins as before. The owner
// sees every control.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} });',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

const stats = { spaces: 0, assigned_tasks_open: 0, assigned_tasks_total: 0, led_projects: 0, wiki_pages: 0, active_mcp_tokens: 0, active_api_keys: 0, active_oauth_grants: 0 };
function member(id: string, name: string, kind: 'human' | 'agent', role: string, ownerOnly = role === 'owner' || role === 'admin') {
  return {
    id, name, email: kind === 'human' ? `${id}@example.test` : null, kind, avatar_url: null, title: null, profile_summary: null,
    expertise_tags: [], timezone: 'UTC', status_emoji: null, status_text: null, last_seen_at: null, email_verified: true,
    role, owner_only: ownerOnly, is_active: true, joined_at: null, lifecycle_status: 'active', pending_invite_id: null, pending_invite_expires_at: null,
    stats,
    agent: kind === 'agent' ? { id: `emp-${id}`, name, role: 'project_manager', trust_level: 'standard', runtime_kind: 'custom', certification_status: null, is_active: true, unhealthy: false, last_mcp_call_at: null, last_heartbeat_at: null } : null,
  };
}
const MEMBERS = [
  member('admin-agent', 'Admin Agent', 'agent', 'admin'),
  member('admin-person', 'Admin Person', 'human', 'admin'),
  member('member-agent', 'Member Agent', 'agent', 'member'),
  // Demoted by the owner: member now, but was admin, so still the owner's (the API sends owner_only).
  member('former-admin-agent', 'Demoted Agent', 'agent', 'member', true),
];

async function controlsFor(viewerRole: 'admin' | 'owner') {
  const page = path.join(web, 'src/app/(app)/settings/members/page.tsx');
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const bundle = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import MembersPage from ${JSON.stringify(page)};
import { AuthProvider } from ${JSON.stringify(auth)};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(MembersPage)));`,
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
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const tab = await browser.newPage();
    tab.setDefaultTimeout(6000);
    // The page asks for the directory twice: on mount, and again once it knows
    // the viewer is an admin. Each answer selects the first member. Here the
    // first answer is slow, as on a busy runner, so it lands after the second.
    let directoryCalls = 0;
    let directoryAnswered = 0;
    await tab.route('**/*', async (route: any) => {
      const url = new URL(route.request().url());
      const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== 'http://127.0.0.1') return route.abort();
      if (url.pathname === '/settings/members') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      if (url.pathname === '/api/auth/me') {
        return json({ user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: viewerRole }, org: { id: 'org', name: 'Org', slug: 'org' } });
      }
      if (url.pathname === '/api/members/directory') {
        directoryCalls += 1;
        if (directoryCalls === 1) await new Promise((resolve) => setTimeout(resolve, 400));
        await json({ members: MEMBERS, invites: [], summary: { active: 2, pending: 0, inactive: 0, agents: 1 } });
        directoryAnswered += 1;
        return;
      }
      if (url.pathname === '/api/members/seats') return json({ hosted: false });
      const detail = /^\/api\/members\/([^/]+)\/detail$/.exec(url.pathname);
      if (detail) {
        return json({ member: MEMBERS.find((m) => m.id === detail[1]), spaces: [], open_tasks: [], led_projects: [], pending_invites: [], mcp_tokens: [], oauth_grants: [] });
      }
      return route.abort();
    });
    await tab.goto('http://127.0.0.1/settings/members');
    await tab.evaluate((access: string) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', access);
    }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
    await tab.addScriptTag({ content: bundle.outputFiles[0].text });

    // Start only once both directory answers are in and the page shows the
    // first member they select, so neither answer moves the selection later.
    const settle = Date.now();
    while (!(directoryCalls >= 2 && directoryAnswered === directoryCalls)) {
      assert.ok(Date.now() - settle < 6000, `directory answers: ${directoryAnswered} of ${directoryCalls}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await tab.waitForFunction((name: string) => document.querySelector('aside h3')?.textContent?.trim() === name, MEMBERS[0].name);

    const seen: Record<string, { recovery: boolean; role: boolean; remove: boolean }> = {};
    for (const m of MEMBERS) {
      await tab.getByRole('button', { name: new RegExp(m.name) }).first().click();
      // Read the controls in one pass, and only from the side panel once it
      // shows this member's loaded detail, never the previous member's panel
      // or the loading state in between.
      const controls = await tab.waitForFunction(({ name, roleLabel }: { name: string; roleLabel: string }) => {
        const aside = document.querySelector('aside');
        if (aside?.querySelector('h3')?.textContent?.trim() !== name) return null;
        const panel = Array.from(aside.querySelectorAll('div.rounded-md')).find((el) => el.textContent?.includes('Admin actions'));
        if (!panel) return null;
        const labels = Array.from(panel.querySelectorAll('button')).map((button) => button.textContent?.trim());
        return { recovery: labels.includes('Recovery link'), role: labels.includes(roleLabel), remove: labels.includes('Remove') };
      }, { name: m.name, roleLabel: m.role === 'admin' ? 'Admin' : 'Member' });
      seen[m.id] = await controls.jsonValue();
    }
    return seen;
  } finally {
    await browser.close();
  }
}

test("Members page: an admin agent and an admin person are the owner's; a member-level agent is not", async () => {
  const all = { recovery: true, role: true, remove: true };
  const none = { recovery: false, role: false, remove: false };
  assert.deepEqual(await controlsFor('admin'), { 'admin-agent': none, 'admin-person': none, 'member-agent': { recovery: true, role: true, remove: true }, 'former-admin-agent': none });
  assert.deepEqual(await controlsFor('owner'), { 'admin-agent': all, 'admin-person': all, 'member-agent': all, 'former-admin-agent': all });
});
