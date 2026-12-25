import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { act, createElement } from 'react';
import { openPage } from './appearance-dom';
import { settingsNavItems } from '@/lib/settings-navigation';
import { usePageTitle } from '@/lib/use-page-title';

// What a browser tab is called.
const app = new URL('../app/(app)/', import.meta.url);
const { resolveTitle } = createRequire(import.meta.url)('next/dist/lib/metadata/resolvers/resolve-title.js') as {
  resolveTitle(title: unknown, template: string | null): { absolute: string; template: string | null };
};

/** The title Next gives the page at `route`: each layout's, with the template of the one above it. */
async function titleOf(route: string): Promise<string> {
  let title = { absolute: 'Deft', template: '%s — Deft' as string | null };
  const folders = route.split('/').filter(Boolean);
  for (let depth = 1; depth <= folders.length; depth++) {
    const at = folders.slice(0, depth).join('/');
    for (const file of [`${at}/layout.tsx`, ...(depth === folders.length ? [`${at}/page.tsx`] : [])]) {
      const url = new URL(file, app);
      if (!existsSync(url)) continue;
      // Read, not imported: a layout can bring a stylesheet with it.
      const found = /export const metadata = \{ title: (.+) \};/.exec(readFileSync(url, 'utf8'));
      if (found) title = resolveTitle(new Function(`return ${found[1]}`)(), title.template);
    }
  }
  return title.absolute;
}

test('every settings page is called what the menu calls it', async () => {
  for (const { name, href } of settingsNavItems.filter((item) => item.href.startsWith('/settings/'))) {
    assert.equal(await titleOf(href), `${name} — Deft`, href);
  }
  assert.equal(await titleOf('/settings'), 'Settings — Deft');
});

test('Drive, its lists, Notifications, documents and files have a name', async () => {
  for (const [route, name] of [
    ['/drive', 'Drive'], ['/drive/favorites', 'Favourites'], ['/drive/shared', 'Shared with me'], ['/drive/[driveId]', 'Drive'],
    ['/inbox', 'Notifications'], ['/d/[documentId]', 'Document'], ['/f/[fileId]', 'File'],
  ] as const) assert.equal(await titleOf(route), `${name} — Deft`, route);
});

test('the tab follows the name of what is open, and gives it back', async (t) => {
  const page = openPage({ path: '/d/plan' });
  const { document } = page.window;
  document.title = 'Document — Deft';
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.body);
  t.after(() => page.close());
  const Named = ({ name }: { name: string | null }) => { usePageTitle(name); return null; };
  const show = (name: string | null) => act(async () => { root.render(createElement(Named, { name })); });
  await show(null);
  assert.equal(document.title, 'Document — Deft', 'nothing is known yet');
  await show('Harvest plan');
  assert.equal(document.title, 'Harvest plan — Deft');
  await show('Harvest plan 2027');
  assert.equal(document.title, 'Harvest plan 2027 — Deft');
  // The page's own title arrives after the content.
  await act(async () => { document.title = 'File — Deft'; await new Promise((resolve) => setTimeout(resolve, 20)); });
  assert.equal(document.title, 'Harvest plan 2027 — Deft');
  await show('  ');
  assert.equal(document.title, 'Untitled — Deft');
  await show(null);
  assert.equal(document.title, 'File — Deft', 'access lost: the name is gone');
  await show('Harvest plan');
  await act(async () => { root.unmount(); });
  assert.equal(document.title, 'File — Deft');
});
