import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const app = new URL('../src/app/(app)/', import.meta.url);

// Exercise the page callbacks without starting Next or importing any clients.
function loadPage(route, modules) {
  const source = readFileSync(new URL(route + '/page.tsx', app), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React },
  });
  const exports = {};
  runInNewContext(outputText, {
    exports,
    require: name => modules[name] ?? assert.fail('Unexpected import ' + name),
    React: { createElement: (type, props, ...children) => ({ type, props, children }) },
  });
  return exports.default;
}

test('Skills keeps View and Fork without offering an unsupported install', async () => {
  const requests = [];
  const skill = { id: 'one', slug: 'notes', name: 'Notes', source: 'bundled' };
  const state = [];
  let cursor = 0;
  let loaded = false;
  const Page = loadPage('skills', {
    react: {
      useState(initial) {
        const index = cursor++;
        if (!(index in state)) state[index] = initial;
        return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }];
      },
      useCallback: fn => fn,
      useMemo: fn => fn(),
      useEffect: fn => { if (!loaded) fn(); },
    },
    '@/lib/api': { api: { get: async path => {
      requests.push(path);
      return { ok: true, json: async () => path === '/api/skills' ? [skill] : [] };
    } } },
    'next/link': { __esModule: true, default: 'a' },
    'lucide-react': {},
    '@/components/page-header': {},
    '@/components/segmented-tabs': { segmentedTabId: () => 'skills-tab' },
    '@/components/controls/callout': {},
  });
  Page();
  await new Promise(setImmediate);
  loaded = true;
  cursor = 0;
  const actions = [];
  function visit(node) {
    if (node?.type === 'a' || node?.type === 'button') actions.push(node);
    node?.children?.flat().forEach(visit);
  }
  visit(Page());
  const action = label => actions.find(node => node.children.includes(label));
  assert.equal(action('View')?.props.href, '/skills/notes');
  assert.equal(typeof action('Fork')?.props.onClick, 'function');
  assert.ok(!action('Install'), 'Skills still offers Install');
  assert.deepEqual(requests, ['/api/skills']);
});

test('closing an integration preparation opens the installed Apps page', () => {
  const destinations = [];
  const Page = loadPage('apps/integration-preparations/[invocationId]', {
    'next/navigation': {
      useParams: () => ({ invocationId: 'review-1' }),
      useRouter: () => ({ push: href => destinations.push(href) }),
    },
    '@/components/apps/integrations/original-preparation': { OriginalPreparation: 'review' },
  });
  const review = Page();
  assert.equal(review.props.invocationId, 'review-1');
  assert.deepEqual(destinations, []);
  review.props.onClose();
  assert.deepEqual(destinations, ['/settings/apps']);
});
