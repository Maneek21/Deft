import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { serverScopes } from './server-scopes';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build }: typeof import('esbuild') = require('esbuild');
const { chromium }: typeof import('playwright') = require('playwright');

test('a personal connection can keep just the checked task access on phone and laptop', async () => {
  const pictures = process.env.AUTHORIZATION_PICTURES;
  if (pictures) await mkdir(pictures, { recursive: true });
  const fixtures: Record<string, string> = {
    'next/navigation': `const params = new URLSearchParams('client_id=example');
      export const useSearchParams = () => params, useRouter = () => ({});`,
    'next/image': 'export default function Image() { return null }',
    '@/lib/auth-context': `const user = { email: 'reader@example.test', role: 'member' };
      export const useAuth = () => ({ user, loading: false });`,
    '@/lib/api': `export const api = {
      get: async () => Response.json({
        client: {client_name: 'Example'}, scope_selection_mode: 'deft-choice',
        scopes: ${JSON.stringify(serverScopes('REMOTE_MCP_DEFAULT_READ_SCOPES'))},
        available_scopes: ${JSON.stringify(serverScopes('REMOTE_MCP_AUTHORIZATION_SCOPES'))}
      }),
      post: async (_, body) => Response.json({error_description: 'Submitted ' + body.scope}, {status: 400})
    };`,
  };
  const result = await build({
    absWorkingDir: web, bundle: true, write: false, jsx: 'automatic', banner: { js: 'var process = { env: {} };' }, alias: { '@': path.join(web, 'src') },
    stdin: { resolveDir: web, loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import Page from './src/app/oauth/authorize/page';
      createRoot(document.getElementById('root')).render(<Page />);
    ` },
    plugins: [{
      name: 'consent-fixtures',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path }) =>
          Object.hasOwn(fixtures, path) ? { path, namespace: 'fixture' } : undefined);
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) =>
          ({ contents: fixtures[path]!, resolveDir: web, loader: 'tsx' }));
      },
    }],
  });
  const css = await appStyles(['src/app/oauth/authorize/page.tsx', 'src/components/auth-screen.tsx']);
  const browser = await chromium.launch({ executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE });
  try {
    for (const width of [390, 1440]) {
      for (const theme of ['light', 'dark'] as const) {
        const page = await browser.newPage({ viewport: { width, height: 844 }, colorScheme: theme });
        await page.route('**/*', route => route.abort());
        await page.setContent(appHtml({ theme, css }));
        await page.addScriptTag({ content: result.outputFiles![0]!.text });
        await page.getByRole('heading', { name: 'Choose access' }).waitFor();
        if (pictures) {
          await page.evaluate(async () => { await document.fonts.ready; });
          const device = width === 390 ? 'phone' : 'laptop';
          await page.screenshot({ path: path.join(pictures, device + '-' + theme + '.png'),
            fullPage: true, animations: 'disabled' });
          if (process.env.AUTHORIZATION_REVISION === 'before') {
            await page.close();
            continue;
          }
        }
        const tasks = page.getByRole('button', { name: 'Tasks', exact: true });
        await tasks.waitFor();
        assert.match(await page.locator('body').innerText(), /ask for updates each time/i);
        for (const [scope, description] of [['read:workspace', 'private Drive documents'], ['read:wiki', 'personal memory']] as const) {
          const label = page.locator('label').filter({ hasText: scope });
          assert.ok((await label.innerText()).includes(description));
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
        const renewal = page.getByText(/renew this connection even without offline_access/);
        assert.ok(await renewal.isVisible());
        const tick = (scope: string) => page.locator('label').filter({
          has: page.getByText(scope, { exact: true }),
        }).click();
        await tick('read:modules');
        await tick('invoke:apps');
        assert.ok(await page.getByRole('status').filter({ hasText: 'invoke:apps alone' }).isVisible());
        await tick('read:apps');
        assert.ok(await page.getByRole('listitem').filter({ hasText: /propose.*batch.*review/i }).isVisible());
        await tick('read:app-runs');
        assert.ok(await page.getByRole('listitem').filter({ hasText: /cancel unsent/i }).isVisible());
        assert.equal(await page.getByText('Run reviewed App actions as you').count(), 0);
        await tick('read:modules');
        assert.ok(await page.getByText('Run reviewed App actions as you').isVisible());
        assert.ok(await page.getByText(/inspect actions for App records/i).isVisible());
        await tick('Offline access request');
        assert.ok(await renewal.isVisible());
        if (theme === 'dark') await tick('Offline access request');
        await tasks.click();
        assert.equal(await page.locator('input:checked').count(), theme === 'dark' ? 1 : 2);
        assert.ok(await page.getByRole('checkbox', { name: /read:tasks/ }).isChecked());
        await page.getByRole('button', { name: 'Allow access' }).click();
        const expected = theme === 'dark' ? 'read:tasks' : 'read:tasks offline_access';
        await page.getByText('Submitted ' + expected, { exact: true }).waitFor();

        const approval = page.getByRole('checkbox', { name: /approve:actions/ });
        await page.getByRole('button', { name: 'Read only', exact: true }).click();
        assert.ok(!await approval.isChecked() && await approval.isEnabled());
        await tick('write:workspace');
        assert.ok(await approval.isChecked(), 'workspace write includes approval decisions');
        assert.ok(await approval.isDisabled(), 'an included permission cannot be turned off independently');
        assert.match(await page.locator('label').filter({ has: approval }).innerText(), /included.*workspace write/i);
        const count = await page.locator('input:checked').count();
        assert.ok(await page.getByText(new RegExp('^' + count + ' of \\d+ permissions on$')).isVisible());
        assert.ok(await page.getByRole('listitem').filter({ hasText: 'Manage inbox, approvals' }).isVisible());
        await page.getByRole('button', { name: 'Allow access' }).click();
        const submitted = page.getByText(/^Submitted .*write:workspace/);
        await submitted.waitFor();
        assert.doesNotMatch(await submitted.innerText(), /approve:actions/, 'the connector receives only the selected scopes');
        await tick('write:workspace');
        assert.ok(!await approval.isChecked() && await approval.isEnabled());
        await tick('approve:actions');
        await tick('write:workspace');
        assert.ok(await approval.isChecked() && await approval.isDisabled());
        await tick('write:workspace');
        assert.ok(await approval.isChecked() && await approval.isEnabled(), 'an explicit approval choice survives');
        await tick('approve:actions');
        assert.ok(!await approval.isChecked());
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});
