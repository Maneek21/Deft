import assert from 'node:assert/strict';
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
  const fixtures: Record<string, string> = {
    'next/navigation': `const params = new URLSearchParams('client_id=example');
      export const useSearchParams = () => params, useRouter = () => ({});`,
    'next/image': 'export default function Image() { return null }',
    '@/lib/auth-context': `const user = { email: 'reader@example.test' };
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
    absWorkingDir: web, bundle: true, write: false, jsx: 'automatic', alias: { '@': path.join(web, 'src') },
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
        const tasks = page.getByRole('button', { name: 'Tasks', exact: true });
        await tasks.waitFor();
        assert.match(await page.locator('body').innerText(), /ask for updates each time/i);
        for (const [scope, description] of [['read:workspace', 'private Drive documents'], ['read:wiki', 'personal memory']] as const) {
          const label = page.locator('label').filter({ hasText: scope });
          assert.ok((await label.innerText()).includes(description));
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
        await tasks.click();
        assert.equal(await page.locator('input:checked').count(), 1);
        assert.ok(await page.getByRole('checkbox', { name: /read:tasks/ }).isChecked());
        await page.getByRole('button', { name: 'Allow access' }).click();
        await page.getByText('Submitted read:tasks', { exact: true }).waitFor();
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});
