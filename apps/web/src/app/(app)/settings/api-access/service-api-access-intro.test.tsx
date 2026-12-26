import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { settingsNavItems } from '@/lib/settings-navigation';
import { ServiceApiAccessIntro } from './service-api-access-intro';

// Release 157 live check: a key made on this page (permission mcp:read or
// mcp:full) reached nothing: the deprecated /mcp granted it no tools and
// /api/mcp/v1 answered 401. The page no longer makes keys; it lists earlier
// ones and points to the two ways that work.

test('the page says why it makes no new keys and points to agent employees and Personal AI connections', () => {
  const html = renderToStaticMarkup(<ServiceApiAccessIntro />);
  assert.match(html, /New service keys are not created here/);
  assert.match(html, /href="\/settings\/agent-employees"/);
  assert.match(html, /href="\/settings\/mcp-access"/);
  // The words of the link are the name in the menu.
  assert.ok(html.includes(`>${settingsNavItems.find((item) => item.href === '/settings/mcp-access')!.name}</a>`));
  assert.doesNotMatch(html, /Create API Key/);
});

test('the page has no way to create a key', () => {
  const page = readFileSync(new URL('./page.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /Create API Key|api\.post\('\/api\/api-keys'/);
});
