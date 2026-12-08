import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as requestErrors from './module-request-error';
const { moduleRequestErrorFrom } = requestErrors;

const require = createRequire(import.meta.url);
// The packages the test bundles load, each named here, so the App boundary check can see every module this test
// loads. A bundle that asks for anything else fails the test.
const PACKAGES: Record<string, unknown> = {
  react: require('react'),
  'react/jsx-runtime': require('react/jsx-runtime'),
  'lucide-react': require('lucide-react'),
  '@deft/shared/modules': require('@deft/shared/modules'),
  '@deft/shared/module-issues': require('@deft/shared/module-issues'),
};
function listedPackage(id: string): unknown {
  if (Object.hasOwn(PACKAGES, id)) return PACKAGES[id];
  throw new Error(`The test bundle asked for a module this test does not list: ${id}`);
}
const { buildSync } = require('esbuild');
const web = process.cwd();
// Render the real route and real state components. Unreached child panels and data hooks are isolated.
function loadRoute(relative: string, exported: string) {
  const source = readFileSync(path.join(web, relative), 'utf8').replace(
    /import\s+([^;]*?)\s+from\s+['"](@\/components\/[^'"]+)['"];?/g,
    (statement, names, target) => {
      if (target.endsWith('module-primitives')) return statement;
      const declared = names.replace(/[{}]/g, '').split(',').map((s: string) => s.trim()).filter(Boolean);
      return declared.map((name: string) => `const ${name} = () => null;`).join('\n');
    },
  ).replace(/(['"])(@\/(?:hooks\/(?:use-modules|use-apps)|lib\/(?:auth-context|api|module-request-error)))\1/g, (_, quote, target) => `${quote}hostile:${target}${quote}`);
  const result = buildSync({
    stdin: { contents: source + `\nexport const Subject = ${exported};`, resolveDir: path.dirname(path.join(web, relative)), loader: 'tsx' },
    bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
    packages: 'external', alias: { '@': path.join(web, 'src') },
    // Imports are redirected to test-only source using an injected module below.
    external: ['hostile:*', 'next/navigation', 'next/link'],
  }).outputFiles[0].text;
  const state = { role: 'guest', module: { module: null, error: null, isLoading: false, mutate() {} }, record: { record: null, error: null, isLoading: false, mutate() {} } } as any;
  const hooks = new Proxy({}, { get: (_, key) => {
    if (key === 'useModule') return () => state.module;
    if (key === 'useModuleRecord') return () => state.record;
    if (key === 'useModuleRecords') return () => ({ records: [] });
    if (key === 'useModuleSavedViews') return () => ({ views: [] });
    if (key === 'useModuleMembers') return () => ({ members: [] });
    if (key === 'useModuleCapabilities') return () => ({ statusRulesEnabled: false });
    return () => undefined;
  } });
  const mocks: Record<string, unknown> = {
    '@/hooks/use-modules': hooks,
    '@/hooks/use-apps': { useAppNavigation: () => ({ navigation: null, isLoading: false }) },
    '@/lib/auth-context': { useAuth: () => ({ user: { role: state.role }, sessionCacheScope: 'hostile' }) },
    '@/lib/api': { api: {} },
    '@/lib/module-request-error': requestErrors,
    'next/navigation': { useParams: () => ({ slug: 'made-up', collectionKey: 'entries', recordId: 'record-1' }), useRouter: () => ({}), useSearchParams: () => new URLSearchParams() },
    'next/link': { __esModule: true, default: 'a' },
  };
  const loaded = { exports: {} as any };
  new Function('require', 'module', 'exports', result)((id: string) => mocks[id.replace(/^hostile:/, '')] ?? listedPackage(id), loaded, loaded.exports);
  return { state, render: () => renderToStaticMarkup(createElement(loaded.exports.Subject)) };
}

for (const [route, exported] of [
  ['src/components/modules/module-workspace.tsx', 'ModuleWorkspace'],
  ['src/app/(app)/modules/[slug]/[collectionKey]/[recordId]/page.tsx', 'ModuleRecordDetailPage'],
]) {
  test(`${route}: guest refusal renders identically during revalidation; unrelated failures retain Retry`, () => {
    const { state, render } = loadRoute(route, exported);
    let baseline: string | undefined;
    for (const [status, code] of [[403, 'MODULE_ACCESS_DENIED'], [404, 'MODULE_NOT_FOUND']] as const) {
      for (const loading of [false, true]) {
        state.module = { ...state.module, error: moduleRequestErrorFrom(status, { code, error: `secret ${status}` }, ''), isLoading: loading };
        const html = render();
        assert.match(html, /Apps aren’t available to guests/);
        assert.doesNotMatch(html, /Retry|secret|Loading app|Loading record/);
        baseline ??= html;
        assert.equal(html, baseline);
      }
    }
    for (const role of ['guest', 'member', 'admin', 'owner']) {
      state.role = role;
      for (const error of [new TypeError('Failed to fetch'), moduleRequestErrorFrom(500, {}, 'failure'), moduleRequestErrorFrom(403, { code: 'OTHER' }, 'failure'), moduleRequestErrorFrom(404, 'html error', 'failure')]) {
        state.module = { ...state.module, error, isLoading: false };
        assert.match(render(), /Retry/);
        assert.doesNotMatch(render(), /Apps aren’t available to guests/);
      }
      if (role !== 'guest') {
        state.module.error = moduleRequestErrorFrom(403, { code: 'MODULE_ACCESS_DENIED' }, 'denied');
        assert.match(render(), /Retry/);
      }
    }
    if (route.includes('/page.tsx')) {
      state.role = 'guest';
      state.module = { ...state.module, error: null, isLoading: true };
      state.record.error = moduleRequestErrorFrom(404, { code: 'MODULE_NOT_FOUND' }, 'secret');
      state.record.isLoading = true;
      assert.equal(render(), baseline, 'record refusal also wins while module is still loading');
    }
  });
}

test('the actual useModule fetcher preserves HTTP codes and tolerates non-JSON and primitive error bodies', async () => {
  const file = path.join(web, 'src/hooks/use-modules.ts');
  const source = readFileSync(file, 'utf8').replace(/(['"])(@\/lib\/(?:api|auth-context|socket|module-request-error))\1/g, (_, quote, target) => `${quote}hostile:${target}${quote}`);
  const bundle = buildSync({ stdin: { contents: source, loader: 'tsx', resolveDir: path.dirname(file) }, bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic', packages: 'external', alias: { '@': path.join(web, 'src') }, external: ['hostile:*', 'swr', 'swr/infinite'] }).outputFiles[0].text;
  let fetcher: (path: string) => Promise<unknown>;
  let response: Response;
  const mocks: Record<string, unknown> = {
    'swr': { __esModule: true, default: (_key: unknown, callback: typeof fetcher) => { fetcher = callback; return {}; }, mutate() {} },
    'swr/infinite': { __esModule: true, default() {} },
    'hostile:@/lib/api': { api: { get: async () => response } },
    'hostile:@/lib/auth-context': { useAuth: () => ({ sessionCacheScope: 'hostile' }) },
    'hostile:@/lib/socket': { getSocket() {} },
    'hostile:@/lib/module-request-error': requestErrors,
  };
  const loaded = { exports: {} as any };
  new Function('require', 'module', 'exports', bundle)((id: string) => mocks[id] ?? listedPackage(id), loaded, loaded.exports);
  function Harness() { loaded.exports.useModule('made-up'); return null; }
  renderToStaticMarkup(createElement(Harness));
  for (const [status, body, expected] of [
    [403, JSON.stringify({ code: 'MODULE_ACCESS_DENIED', error: 'private message' }), true],
    [404, JSON.stringify({ code: 'MODULE_NOT_FOUND', error: 'missing message' }), true],
    [500, JSON.stringify({ code: 'MODULE_ACCESS_DENIED' }), false],
    [403, '<html>Proxy error</html>', false],
    [404, 'null', false],
    [403, JSON.stringify([{ code: 'MODULE_ACCESS_DENIED' }]), false],
    [404, JSON.stringify({ code: 'OTHER', error: 'failure' }), false],
  ] as const) {
    response = new Response(body, { status });
    await assert.rejects(fetcher!('deft-session:hostile:/api/modules/made-up'), (error: unknown) => {
      assert.ok(error instanceof requestErrors.ModuleRequestError, String(error));
      assert.equal(error.status, status);
      assert.equal(requestErrors.isModuleGuestRefusal(error, 'guest'), expected);
      return true;
    });
  }
});
