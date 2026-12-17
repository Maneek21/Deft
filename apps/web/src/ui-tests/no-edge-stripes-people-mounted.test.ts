import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Release 170, piece 24, round 2: the chosen member in Settings › People, on the real page with the app's styles. With
// no bar on its edge, the chosen row is told by more than its fill: a heavier name, a check where the chevron was, and
// the button says it is the current one. Round 4: its 12px line, and a chosen team's, keep 4.5:1 on the chosen fill at
// rest, hovered, focused and pressed (People and Teams write it in the secondary ink directly).
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }); export const useSearchParams = () => new URLSearchParams(window.location.search);',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};
const stats = { spaces: 2, assigned_tasks_open: 1, assigned_tasks_total: 3, led_projects: 0, wiki_pages: 0, active_mcp_tokens: 0, active_api_keys: 0, active_oauth_grants: 0 };
const member = (id: string, name: string, title: string) => ({
  id, name, email: `${id}@example.test`, kind: 'human', avatar_url: null, title, profile_summary: null, expertise_tags: [], timezone: 'UTC',
  status_emoji: null, status_text: null, last_seen_at: null, email_verified: true, role: 'member', owner_only: false, is_active: true, joined_at: null,
  lifecycle_status: 'active', pending_invite_id: null, pending_invite_expires_at: null, stats, agent: null,
});
const MEMBERS = [member('kai', 'Kai Moreno', 'Engineering lead'), member('mei', 'Mei Lin Zhang', 'Designer'), member('jonah', 'Jonah Becker', 'Support')];
const jwt = (claims: Record<string, string>) => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
const team = (id: string, name: string, handle: string) => ({
  id, name, handle, description: null, type: 'team', visibility: 'org', avatar_url: null, color: null, lead_user_id: null, default_space_id: null,
  is_archived: false, member_count: 3, resource_count: 2, current_user_role: null,
});
const TEAMS = [team('t-eng', 'Engineering', 'engineering'), team('t-design', 'Design', 'design'), team('t-support', 'Support', 'support')];

/** An opaque computed colour, rgb(…) or color(srgb …), as 0–255 channels. */
function rgb(value: string): [number, number, number] {
  const srgb = value.match(/^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)/);
  if (srgb) return [1, 2, 3].map((i) => Number(srgb[i]) * 255) as [number, number, number];
  const plain = value.match(/^rgba?\((\d+), (\d+), (\d+)(?:, 1)?\)$/);
  assert.ok(plain, `an opaque colour (${value})`);
  return [1, 2, 3].map((i) => Number(plain![i])) as [number, number, number];
}
function contrast(a: string, b: string): number {
  const lum = (c: [number, number, number]) => { const [r, g, bl] = c.map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * bl; };
  const [hi, lo] = [lum(rgb(a)), lum(rgb(b))].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * The chosen row's 12px line against its own fill at rest, hovered, focused (by keyboard) and pressed: each at least
 * 4.5:1, the line in the chosen quiet ink, and the fill answering to hover and, further, to a press.
 */
async function secondaryLineHolds(tab: any, row: any, where: string) {
  const read = async () => {
    await row.evaluate(async (el: Element) => { await Promise.all(el.getAnimations({ subtree: true }).map((motion) => motion.finished)); });
    return row.evaluate((el: Element) => {
      const line = [...el.querySelectorAll('p')].find((p) => getComputedStyle(p).fontSize === '12px')!;
      const probe = document.createElement('i'); probe.style.color = 'var(--quiet-on-chosen)'; el.append(probe);
      const quiet = getComputedStyle(probe).color; probe.remove();
      return { ink: getComputedStyle(line).color, fill: getComputedStyle(el).backgroundColor, quiet };
    });
  };
  const seen: Record<string, { ink: string; fill: string; quiet: string }> = {};
  await tab.mouse.move(0, 0);
  seen.rest = await read();
  await row.hover();
  seen.hovered = await read();
  await tab.mouse.down();
  seen.pressed = await read();
  await tab.mouse.up();
  await tab.mouse.move(0, 0);
  await tab.keyboard.press('Shift');
  await row.focus();
  seen.focused = await read();
  await row.blur();
  for (const [state, look] of Object.entries(seen)) {
    assert.equal(look.ink, look.quiet, `${where} ${state}: the line in the chosen quiet ink`);
    const ratio = contrast(look.ink, look.fill);
    assert.ok(ratio >= 4.5, `${where} ${state}: the 12px line at ${ratio.toFixed(2)}:1`);
  }
  assert.notEqual(seen.hovered!.fill, seen.rest!.fill, `${where}: hover shows`);
  assert.notEqual(seen.pressed!.fill, seen.hovered!.fill, `${where}: a press shows beyond hover`);
}

for (const theme of ['light', 'dark'] as const) test(`${theme}: the chosen member reads as chosen beyond its fill`, async () => {
  const css = await appStyles(['src/app/(app)/settings/members', 'src/components']);
  const bundle = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import MembersPage from ${JSON.stringify(path.join(web, 'src/app/(app)/settings/members/page.tsx'))};
import { AuthProvider } from ${JSON.stringify(path.join(web, 'src/lib/auth-context.tsx'))};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(MembersPage)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    tab.setDefaultTimeout(8000);
    const errors: string[] = [];
    tab.on('pageerror', (error: Error) => errors.push(error.message));
    await tab.route('**/*', async (route: any) => {
      const url = new URL(route.request().url());
      const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== ORIGIN) return route.abort();
      if (url.pathname === '/settings/members') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css }) });
      if (url.pathname === '/api/auth/me') return json({ user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: 'owner' }, org: { id: 'org', name: 'Org', slug: 'org' } });
      if (url.pathname === '/api/members/directory') return json({ members: MEMBERS, invites: [], summary: { active: 3, pending: 0, inactive: 0, agents: 0 } });
      if (url.pathname === '/api/members/seats') return json({ hosted: false });
      const detail = /^\/api\/members\/([^/]+)\/detail$/.exec(url.pathname);
      if (detail) return json({ member: MEMBERS.find((m) => m.id === detail[1]), spaces: [], open_tasks: [], led_projects: [], pending_invites: [], mcp_tokens: [], oauth_grants: [] });
      return json({});
    });
    await tab.goto(`${ORIGIN}/settings/members`);
    await tab.evaluate((access: string) => { localStorage.setItem('deft-access-token', access); localStorage.setItem('deft-refresh-token', access); }, jwt({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
    await tab.addScriptTag({ content: bundle.outputFiles[0].text });

    const row = (name: string) => tab.locator('button.deft-list-row').filter({ hasText: name });
    await row('Mei Lin Zhang').click();
    await tab.waitForFunction(() => document.querySelector('button.deft-list-row[aria-current="true"]')?.textContent?.includes('Mei Lin Zhang'));
    await tab.mouse.move(0, 0);
    await tab.waitForTimeout(300);
    const look = (name: string) => row(name).evaluate((el: Element) => {
      const nameEl = el.querySelector('p[title]')!;
      const sub = el.querySelectorAll('p')[1]!;
      const fill = document.createElement('i'); fill.style.backgroundColor = 'var(--bg-chosen)';
      const ink = document.createElement('i'); ink.style.color = el.getAttribute('aria-current') ? 'var(--quiet-on-chosen)' : 'var(--on-surface-variant)';
      document.body.append(fill, ink);
      const [chosenFill, secondaryInk] = [getComputedStyle(fill).backgroundColor, getComputedStyle(ink).color];
      fill.remove(); ink.remove();
      return {
        current: el.getAttribute('aria-current'), weight: getComputedStyle(nameEl).fontWeight, check: Boolean(el.querySelector('[data-member-chosen]')),
        before: getComputedStyle(el, '::before').content, filled: getComputedStyle(el).backgroundColor === chosenFill,
        shadow: getComputedStyle(el).boxShadow, left: getComputedStyle(el).borderLeftWidth,
        secondary: getComputedStyle(sub).color === secondaryInk,
      };
    });
    assert.deepEqual(await look('Mei Lin Zhang'), { current: 'true', weight: '700', check: true, before: 'none', filled: true, shadow: 'none', left: '0px', secondary: true });
    for (const other of ['Kai Moreno', 'Jonah Becker']) {
      const seen = await look(other);
      assert.deepEqual({ current: seen.current, weight: seen.weight, check: seen.check, filled: seen.filled }, { current: null, weight: '500', check: false, filled: false }, other);
    }
    await secondaryLineHolds(tab, row('Mei Lin Zhang'), `${theme} People`);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

for (const theme of ['light', 'dark'] as const) test(`${theme}: a chosen team's 12px line keeps 4.5:1 at rest, hovered, focused and pressed`, async () => {
  const css = await appStyles(['src/app/(app)/settings/teams', 'src/components']);
  const bundle = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import TeamsPage from ${JSON.stringify(path.join(web, 'src/app/(app)/settings/teams/page.tsx'))};
import { AuthProvider } from ${JSON.stringify(path.join(web, 'src/lib/auth-context.tsx'))};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(TeamsPage)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    tab.setDefaultTimeout(8000);
    const errors: string[] = [];
    tab.on('pageerror', (error: Error) => errors.push(error.message));
    await tab.route('**/*', async (route: any) => {
      const url = new URL(route.request().url());
      const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== ORIGIN) return route.abort();
      if (url.pathname === '/settings/teams') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css }) });
      if (url.pathname === '/api/auth/me') return json({ user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: 'owner' }, org: { id: 'org', name: 'Org', slug: 'org' } });
      if (url.pathname === '/api/teams') return json(TEAMS);
      // The team on screen is not what this test reads: its detail is left unanswered.
      if (url.pathname.startsWith('/api/teams/')) return json({ error: 'Not here', code: 'NOT_FOUND' }, 404);
      return json([]);
    });
    await tab.goto(`${ORIGIN}/settings/teams`);
    await tab.evaluate((access: string) => { localStorage.setItem('deft-access-token', access); localStorage.setItem('deft-refresh-token', access); }, jwt({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
    await tab.addScriptTag({ content: bundle.outputFiles[0].text });

    const row = (name: string) => tab.locator('button.deft-list-row').filter({ hasText: name });
    await row('Design').click();
    await tab.waitForFunction(() => document.querySelector('button.deft-list-row[data-selected="true"]')?.textContent?.includes('#design'));
    await secondaryLineHolds(tab, row('Design'), `${theme} Teams`);
    // A team that is not chosen keeps the secondary ink for its line.
    assert.equal(await row('Support').evaluate((el: Element) => {
      const probe = document.createElement('i'); probe.style.color = 'var(--on-surface-variant)'; document.body.append(probe);
      const plain = getComputedStyle(probe).color; probe.remove();
      return getComputedStyle([...el.querySelectorAll('p')].find((p) => getComputedStyle(p).fontSize === '12px')!).color === plain;
    }), true, 'an unchosen team keeps the secondary ink');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
