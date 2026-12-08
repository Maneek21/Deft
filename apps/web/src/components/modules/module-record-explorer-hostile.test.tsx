import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';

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
const file = path.join(web, 'src/components/modules/module-record-explorer.tsx');
// Use the real explorer and shared column, replacing only data and the drag transport.
const source = readFileSync(file, 'utf8')
  .replace("import { ModuleRecordNextTask, useModuleRecordNextTasks } from './module-record-next-task';", 'const ModuleRecordNextTask = () => null; const useModuleRecordNextTasks = () => ({data:{}});')
  .replace("import { ModuleBoardMoveDialog } from './module-board-move-dialog';", 'const ModuleBoardMoveDialog = () => null;')
  .replace("import { ModuleAppRunOutcomeBadge } from './module-app-run-outcome';", 'const ModuleAppRunOutcomeBadge = () => null;')
  .replace("'@/hooks/use-app-actions'", "'hostile:outcomes'");
const bundled = buildSync({ stdin: { contents: source, loader: 'tsx', resolveDir: path.dirname(file) }, bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic', packages: 'external', alias: { '@': path.join(web, 'src') }, external: ['hostile:*', '@dnd-kit/core', 'next/link'] }).outputFiles[0].text;
const transport: any = { props: null, draggable: [], droppable: [] };
const mocks: any = {
  'hostile:outcomes': { useModuleAppRunOutcomes: () => ({ outcomesByResourceId: new Map() }) },
  'next/link': { __esModule: true, default: 'a' },
  '@dnd-kit/core': {
    DndContext: (props: any) => { transport.props = props; return props.children; },
    DragOverlay: () => null, PointerSensor: () => null, useSensor: () => ({}), useSensors: () => [],
    useDroppable: (props: any) => { transport.droppable.push(props); return { setNodeRef() {}, isOver: false }; },
    useDraggable: (props: any) => { transport.draggable.push(props); return { attributes: {}, listeners: {}, setNodeRef() {} }; },
  },
};
const loaded = { exports: {} as any };
new Function('require', 'module', 'exports', bundled)((id: string) => mocks[id] ?? listedPackage(id), loaded, loaded.exports);
const field = (key: string, type: string, options: any[] = []) => ({ key, label: key, type, options, required: false, multiple: false });
const view = { key: 'board', name: 'Board', type: 'board', groupBy: 'stage', fields: ['name', 'stage'] };
const collection = { key: 'entries', name: 'Entries', singularName: 'Entry', titleField: 'name', subtitleFields: [], fields: [field('name', 'text'), field('stage', 'single_select', [{ value: 'in_progress', label: 'In progress' }, { value: 'done', label: 'Done' }, { value: 'column:odd', label: 'Odd' }])], views: [view] };
const records = [{ id: 'r1', collectionKey: 'entries', data: { name: 'Made up entry', stage: 'in_progress' }, revision: 3 }, { id: 'r2', collectionKey: 'entries', data: { name: 'Unassigned entry' }, revision: 1 }];
function render(extra: any = {}) {
  transport.draggable = []; transport.droppable = [];
  return renderToStaticMarkup(createElement(loaded.exports.ModuleRecordExplorer, { slug: 'made-up', collection, view, records, providerInstanceId: 'install-1', search: '', sort: null, filter: null, recordHref: (id: string) => `/records/${id}`, onViewChange() {}, onSearchChange() {}, onSortChange() {}, onFilterChange() {}, onControlsClear() {}, ...extra }));
}

test('App board passes prefixed ids to the real shared columns and retains accessible per-card movement', () => {
  const html = render({ onMove() {}, manifestDigest: 'digest' });
  assert.deepEqual(transport.droppable.map((p: any) => p.id), ['column:in_progress', 'column:done', 'column:column:odd', 'column:']);
  assert.match(html, /<section aria-label="stage: No value"/);
  assert.match(html, /aria-label="Change stage for Made up entry"/);
  assert.doesNotMatch(html, /status-pulse|Add task to|No tasks/);
  assert.match(html, /No records/);
});

test('prefixed drop targets preserve option values, clear via empty target, and reject unrelated targets', async () => {
  const originalWindow = (globalThis as any).window;
  (globalThis as any).window = { setTimeout };
  try {
    const moves: any[] = [];
    render({ onMove: (...args: any[]) => { moves.push(args); }, manifestDigest: 'captured-digest' });
    const drop = (target: string | null) => transport.props.onDragEnd({ active: { id: 'r1' }, over: target === null ? null : { id: target } });
    for (const target of ['column:done', 'column:column:odd', 'column:', 'done', 'column:in_progress', null]) drop(target);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(moves.map((args) => args[2]), ['done', 'column:odd', '']);
    assert.ok(moves.every((args) => args[0].id === 'r1' && args[1].key === 'stage' && args[3] === 'captured-digest' && typeof args[4] === 'string'));
  } finally { (globalThis as any).window = originalWindow; }
});

test('read-only App boards expose neither draggable cards nor Change buttons', () => {
  const html = render();
  assert.ok(transport.draggable.every((p: any) => p.disabled === true));
  assert.doesNotMatch(html, /Change stage|cursor:grab/);
});
