import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build }: typeof import('esbuild') = require('esbuild');
const { chromium }: typeof import('playwright') = require('playwright');
const directory = process.env.SETTINGS_PICTURES;
const before = directory && process.env.SETTINGS_REVISION === 'before';
const fixtures: Record<string, string> = {
  // Next exposes a default class map. esbuild exposes the same local classes as named exports.
  './page.module.css': `import * as styles from './src/app/(app)/settings/mcp-access/page.module.css'; export default styles;`,
  'next/link': 'export default function Link({ href, children }) { return <a href={href}>{children}</a> }',
  '@/components/app-header-context': 'export function useSetPageContext() {}',
  '@/components/personal-agents-card': 'export const PersonalAgentsCard = () => null;',
  '@/lib/api': `export const api = { get: async path => Response.json(path === '/api/oauth/readiness'
    ? { https_ready: true, mcp_endpoint_url: 'https://workspace.example.test/api/mcp/v1' }
    : { is_guest: false, tokens: [], grants: [], revoked_tokens: [], revoked_grants: [] }) };`,
};

test('first connection, access choices and hosted connector instructions', async () => {
  const result = await build({
    absWorkingDir: web, bundle: true, write: false, outdir: 'out', jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    loader: { '.module.css': 'local-css', '.woff2': 'dataurl', '.woff': 'dataurl' },
    stdin: { resolveDir: web, loader: 'tsx', contents: `
      import '@fontsource/instrument-sans/400.css';
      import '@fontsource/instrument-sans/500.css';
      import '@fontsource/instrument-sans/600.css';
      import '@fontsource/instrument-sans/700.css';
      import '@fontsource-variable/literata/opsz.css';
      import '@fontsource/jetbrains-mono/400.css';
      import { createRoot } from 'react-dom/client';
      import Settings from './src/app/(app)/settings/mcp-access/page';
      createRoot(document.getElementById('root')).render(<Settings />);
    ` },
    plugins: [{
      name: 'settings-fixtures',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path }) =>
          Object.hasOwn(fixtures, path) ? { path, namespace: 'fixture' } : undefined);
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) =>
          ({ contents: fixtures[path]!, resolveDir: web, loader: 'tsx' }));
      },
    }],
  });
  const styles = await appStyles(['src/app/(app)/settings/mcp-access', 'src/components/settings-steps.tsx']);
  const { outputFiles } = result;
  assert.ok(outputFiles, 'Settings bundle must be in memory');
  const stylesheet = outputFiles.find(file => file.path.endsWith('.css'));
  const bundle = outputFiles.find(file => file.path.endsWith('.js'));
  assert.ok(stylesheet && bundle, 'Settings needs both styles and script');
  const css = styles + stylesheet.text;
  const script = bundle.text;
  if (directory) await mkdir(directory, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE });
  try {
    for (const [device, width, height] of [['laptop', 1440, 900], ['phone', 390, 844]] as const) {
      for (const theme of ['light', 'dark'] as const) {
        if (!directory && (device !== 'laptop' || theme !== 'light')) continue;
        const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme });
        await page.route('**/*', route => route.abort());
        await page.setContent(appHtml({ theme, css }));
        await page.addScriptTag({ content: script });
        await page.getByText('Connect your first AI app', { exact: true }).waitFor();
        const capture = async (step: string) => {
          if (!directory) return;
          await page.evaluate(async () => { await document.fonts.ready; window.scrollTo(0, 0); });
          await page.screenshot({ path: path.join(directory, device + '-' + theme + '-' + step + '.png'),
            fullPage: true, animations: 'disabled' });
        };
        const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
        if (!before) {
          const intro = await page.getByRole('region', { name: 'Your connections' }).innerText();
          assert.match(intro, /ask for updates/i);
          assert.match(intro, /who can open/i);
        }
        await capture('connections');
        await click('Add connection');
        await capture('choose');
        await click('Review access');
        const access = page.getByRole('combobox', { name: /Access level/ });
        const summary = page.locator('fieldset summary');
        for (const preset of ['read', 'operate']) {
          await access.selectOption(preset);
          const card = page.locator('fieldset h3 + p');
          const scope = preset === 'read' ? 'read:workspace' : 'write:workspace';
          const row = page.locator('fieldset li').filter({ hasText: scope });
          const expected = preset === 'read' ? /read.*Drive documents.*can open/i : /edit Drive documents.*suggestion/i;
          if (!before) {
            assert.equal(await row.isVisible(), false);
            assert.ok(await card.isVisible());
            const copy = await card.innerText();
            assert.match(copy, expected);
            if (preset === 'read') {
              assert.doesNotMatch(copy, /edit|suggest/i);
            } else {
              for (const capability of [/tasks/i, /post messages/i, /wiki/i, /app records/i, /calendar/i,
                /inbox/i, /approvals/i, /projects/i, /agents/i]) assert.match(copy, capability);
            }
          }
          await summary.click();
          if (!before) assert.match(await row.innerText(), expected);
          await capture(preset);
          await summary.click();
        }
        await click('Back');
        for (const [client, firstStep] of [
          ['Claude Desktop', /In Claude, open Settings/],
          ['ChatGPT web', /In ChatGPT web, open Plugins/],
        ] as const) {
          const option = page.getByRole('button').filter({ hasText: client });
          if (!before) assert.match(await option.innerText(), /account/i);
          await option.click();
          await click('Review access');
          await click('Continue to connect');
          const instructions = await page.locator('ol.list-decimal').innerText();
          if (!before) {
            assert.match(instructions, firstStep);
            assert.match(instructions, /read-only/i);
            assert.match(instructions, /write permissions/i);
          }
          await capture(client.split(' ')[0]!.toLowerCase());
          await click('Back');
          await click('Back');
        }
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});
