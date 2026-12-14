import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { ModuleAppTile, PackageAppTile, StatusPill } from '@/components/apps/home/app-tiles';
import { AppInstallationStatus } from '@/components/apps/app-management-summary';
import { ModuleStatusBadge } from '@/components/modules/module-primitives';
import { ModuleCollectionNav } from '@/components/modules/module-collection-nav';
import { clearExperienceView, renderExperienceView, EXPERIENCE_RENDERER_CSS } from '@/lib/app-experience-renderer';
import type { ExperienceView } from '@/lib/app-experience-bridge';
import type { ModuleInstallation } from '@/lib/modules';
import type { AppInstallation } from '@/lib/apps';

// The Apps screens (170): shared controls, the type scale, the fixed status colours, long names on a phone, and Apps
// that follow the person's highlight and mode.

const SRC = fileURLToPath(new URL('../', import.meta.url));
const ROOTS = ['app/(app)/modules', 'app/(app)/apps', 'components/apps', 'components/modules'];
const walk = (dir: string): string[] => readdirSync(SRC + dir, { withFileTypes: true }).flatMap((entry) => {
  const path = `${dir}/${entry.name}`;
  if (entry.isDirectory()) return walk(path);
  return /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
});
const FILES = [...ROOTS.flatMap(walk), 'app/(app)/settings/apps/apps-client.tsx', 'app/not-found.tsx'].map((file) => ({ file, text: readFileSync(SRC + file, 'utf8') }));
const lineOf = (text: string, at: number) => text.slice(0, at).split('\n').length;
/** Each opening tag of the named elements, with its attributes, as written. */
function tags(text: string, names: string) {
  return [...text.matchAll(new RegExp(`<(?:${names})(?=[\\s>/])`, 'g'))].map((match) => {
    let depth = 0;
    let end = match.index;
    for (; end < text.length; end += 1) {
      const c = text[end];
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
      else if (c === '>' && depth === 0) break;
    }
    return { tag: text.slice(match.index, end + 1), line: lineOf(text, match.index) };
  });
}
const found = (pattern: RegExp) => FILES.flatMap(({ file, text }) => [...text.matchAll(pattern)].map((m) => `${file}:${lineOf(text, m.index!)} ${m[0]}`));

test('.deft-pill is only a filter: every Apps button uses the button classes', () => {
  const wrong = FILES.flatMap(({ file, text }) => [
    ...tags(text, 'button|Link|a').filter(({ tag }) => /\bdeft-pill\b/.test(tag) && !/data-active=/.test(tag)).map(({ line }) => `${file}:${line}`),
    ...[...text.matchAll(/=\s*'[^'\n]*\bdeft-pill\b[^'\n]*'/g)].map((m) => `${file}:${lineOf(text, m.index!)} ${m[0]}`),
  ]);
  assert.deepEqual(wrong, []);
});

test('no Apps file sets a button fill or white text by hand', () => {
  // A ticked box fills itself; a button or a link takes its fill from its class.
  const filled = FILES.flatMap(({ file, text }) => tags(text, 'button|Link|a').filter(({ tag }) => /background:\s*[^,}\n]*var\(--(?:accent-fill|error|danger)\)/.test(tag)).map(({ line }) => `${file}:${line}`));
  assert.deepEqual(filled, []);
  assert.deepEqual(found(/\btext-white\b|color:\s*'(?:white|#fff)'|\bbg-primary\b|text-primary-foreground|deft-pill-active/g), []);
});

test('nothing under 11px, no capitals by style, no colour of its own, no sparkles', () => {
  const small = FILES.flatMap(({ file, text }) => [...text.matchAll(/(?:text-\[|fontSize:\s*['"]?)(\d*\.?\d+)(px|rem)?/g)]
    .filter((m) => Number(m[1]) * (m[2] === 'rem' ? 16 : 1) < 11).map((m) => `${file}:${lineOf(text, m.index!)} ${m[0]}`));
  assert.deepEqual(small, []);
  assert.deepEqual(found(/\buppercase\b|textTransform/g), []);
  assert.deepEqual(found(/#[0-9a-fA-F]{6}\b|rgba\(/g), []);
  assert.deepEqual(found(/Sparkles/g), []);
});

test('a page title is the page title class', () => {
  const titles = FILES.flatMap(({ file, text }) => tags(text, 'h1').map((t) => ({ file, ...t })));
  assert.ok(titles.length >= 6, 'the titles are found');
  assert.deepEqual(titles.filter(({ tag }) => !/sr-only|deft-page-title/.test(tag)).map(({ file, line }) => `${file}:${line}`), []);
});

test('every field has the input edge', () => {
  const bare = FILES.flatMap(({ file, text }) => tags(text, 'input|select|textarea').flatMap(({ tag, line }) => {
    if (/type=\{?["'](?:checkbox|radio|file|hidden)["']/.test(tag)) return [];
    // A class held in a constant of the same file counts.
    const held = [...tag.matchAll(/className=\{[`\s]*\$?\{?(\w+)/g)].map((m) => new RegExp(`const ${m[1]}\\s*=\\s*(['"\`])([^\\n]*?)\\1`).exec(text)?.[2] ?? '');
    const all = [tag, ...held].join(' ');
    // A field inside a box that draws the edge says so with data-boxed.
    return /\bdeft-input\b|--input-border|data-boxed/.test(all) ? [] : [`${file}:${line}`];
  }));
  assert.deepEqual(bare, []);
});

test('a borderless field sits in a box that has the input edge', () => {
  for (const { file, text } of FILES) {
    if (/data-boxed/.test(text)) assert.match(text, /border(?:-[tb])?-\[var\(--input-border\)\]|var\(--input-border\)/, file);
  }
});

const long = 'Print floor job tickets and finishing schedule for the autumn season';
const moduleInstallation = (name: string): ModuleInstallation => ({
  id: 'i1', slug: 'jobs', moduleId: 'workspace.jobs', source: 'sideloaded', enabled: false, agentAccess: 'none', activeVersionId: 'v1', manifestDigest: 'sha256:a', owningAppInstallationId: null,
  manifest: { schemaVersion: '1', moduleId: 'workspace.jobs', slug: 'jobs', name, description: null, version: '1.0.0', icon: null, collections: [], navigation: null, raw: {} },
});
const noop = () => {};

test('L-196: a long App name wraps, on its tile and as a page title', () => {
  const tiles = render(<>
    <ModuleAppTile module={moduleInstallation(long)} bundled={null} canManage busy={false} onToggle={noop} onAgentAccess={noop} onUploadVersion={noop} onBundledUpdate={noop} />
    <PackageAppTile app={{ id: 'a', app_id: 'io.example', name: long, version: '1.0.0', state: 'staged', manifest: { description: null, modules: [] } } as unknown as AppInstallation} canManage />
  </>);
  const names = [...tiles.matchAll(/<h3[^>]*class="([^"]*)"/g)].map((m) => m[1]!);
  assert.equal(names.length, 2);
  for (const cls of names) {
    assert.match(cls, /\[overflow-wrap:anywhere\]/);
    assert.doesNotMatch(cls, /\btruncate\b|line-clamp/);
  }
  const workspace = FILES.find((f) => f.file === 'components/modules/module-workspace.tsx')!.text;
  const [title] = tags(workspace, 'h1');
  assert.match(title!.tag, /\[overflow-wrap:anywhere\]/);
  assert.doesNotMatch(title!.tag, /\btruncate\b/);
});

test('state badges use the fixed status colours, with their word', () => {
  for (const [tone, name] of [['on', 'done'], ['off', 'neutral'], ['review', 'review'], ['failed', 'blocked']] as const) {
    const html = render(<StatusPill tone={tone}>Word</StatusPill>);
    assert.ok(html.includes(`var(--status-${name}-fg)`) && html.includes(`var(--status-${name}-bg)`), `${tone} is ${name}`);
    assert.match(html, /Word/);
  }
  assert.match(render(<ModuleStatusBadge enabled />), /--status-done-bg.*>On</);
  assert.match(render(<ModuleStatusBadge enabled={false} />), /--status-neutral-bg.*>Off</);
});

test('record types and record views switch with the shared tabs', () => {
  const html = render(<ModuleCollectionNav moduleName="Jobs" collections={[{ key: 'jobs', name: 'Jobs' }, { key: 'machines', name: 'Machines' }]} activeKey="jobs" onSelect={noop} />);
  assert.match(html, /role="tablist"[^>]*class="deft-tabs/);
  assert.equal((html.match(/role="tab"/g) ?? []).length, 2);
  assert.match(html, /aria-selected="true"[^>]*class="deft-tab"|class="deft-tab"[^>]*aria-selected="true"/);
  const explorer = FILES.find((f) => f.file === 'components/modules/module-record-explorer.tsx')!.text;
  assert.match(explorer, /<SegmentedTabs/);
});

test('record groups take the six person tints', () => {
  const explorer = FILES.find((f) => f.file === 'components/modules/module-record-explorer.tsx')!.text;
  assert.match(explorer, /var\(--person-tint-\$\{[^}]*% 6[^}]*\}-fg\)/);
});

test('App fields have the input edge, and the canvas draws in the highlight', () => {
  const rule = (selector: RegExp) => {
    const match = [...EXPERIENCE_RENDERER_CSS.matchAll(/([^{}\n]+)\{([^{}]*)\}/g)].filter((m) => selector.test(m[1]!));
    assert.ok(match.length, `${selector}`);
    return match.map((m) => m[2]!).join(';');
  };
  assert.match(rule(/input:not\(\[type="checkbox"\]\)/), /border:1px solid var\(--input-border\)/);
  assert.doesNotMatch(rule(/\.ex-field input,|\.ex-field-search input/), /border-color:transparent/);
  assert.match(rule(/^\.deft-experience canvas/), /(?:^|; ?)color:var\(--primary\)/);
});

test('an open App redraws its canvas when the highlight or the mode changes, and stops watching when it closes', () => {
  const keys = ['document', 'window', 'getComputedStyle', 'MutationObserver', 'requestAnimationFrame', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement'];
  const saved = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const drawn: string[] = [];
  let colour = 'rgb(95, 79, 209)';
  class Node {
    children: Node[] = []; dataset: Record<string, string> = {}; className = ''; textContent = ''; scrollTop = 0; isConnected = true;
    classList = { add() {}, toggle() {}, remove() {}, contains: () => false };
    constructor(readonly tagName: string) {}
    get firstElementChild() { return this.children[0]; }
    append(...children: Node[]) { this.children.push(...children); }
    replaceChildren(...children: Node[]) { this.children = children; }
    setAttribute() {} removeAttribute() {} addEventListener() {} contains() { return false; }
    querySelectorAll(): Node[] { return []; }
    querySelector() { return null; }
    getBoundingClientRect() { return { width: 100, height: 50, left: 0, top: 0 }; }
    getContext() {
      const ctx = { scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, lineWidth: 0, lineJoin: '', lineCap: '', strokeStyle: '', stroke: () => { drawn.push(ctx.strokeStyle); } };
      return ctx;
    }
  }
  let watched: { run: () => void; target?: unknown; filter?: string[]; live: boolean } | undefined;
  const html = new Node('HTML');
  Object.assign(globalThis, {
    document: { createElement: (tag: string) => new Node(tag.toUpperCase()), documentElement: html, activeElement: null },
    window: { devicePixelRatio: 1 },
    getComputedStyle: () => ({ color: colour }),
    MutationObserver: class {
      constructor(run: () => void) { watched = { run, live: false }; }
      observe(target: unknown, options: { attributeFilter: string[] }) { Object.assign(watched!, { target, filter: options.attributeFilter, live: true }); }
      disconnect() { watched!.live = false; }
    },
    requestAnimationFrame: (run: () => void) => { run(); return 1; },
    HTMLElement: Node, HTMLInputElement: class {}, HTMLTextAreaElement: class {},
  });
  try {
    const container = new Node('DIV') as unknown as HTMLElement;
    const view = { root: { kind: 'canvas', id: 'sketch', strokes: [{ points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }] } } as unknown as ExperienceView;
    renderExperienceView(container, view, () => {}, {});
    assert.deepEqual(drawn, ['rgb(95, 79, 209)']);
    assert.equal(watched?.target, html);
    assert.deepEqual(watched?.filter, ['class', 'data-accent']);
    colour = 'rgb(61, 107, 82)';
    watched!.run();
    assert.deepEqual(drawn, ['rgb(95, 79, 209)', 'rgb(61, 107, 82)']);
    clearExperienceView(container);
    assert.equal(watched!.live, false);
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

// A style written beside a class beats it, and so does a rule in a page's own <style>. apps-screens-mounted.test.ts
// measures what is drawn; these name the line.
test('no field sets an edge or a fill beside the field class', () => {
  const wrong = FILES.flatMap(({ file, text }) => tags(text, 'input|select|textarea').flatMap(({ tag, line }) => {
    if (!/deft-input|className=\{(?:control|field)\}/.test(tag)) return [];
    const held = [...tag.matchAll(/style=\{\s*(\w+)\s*\}/g)].map((m) => new RegExp(`const ${m[1]}\\s*=\\s*\\{([\\s\\S]*?)\\};`).exec(text)?.[1] ?? m[0]);
    const style = [...tag.matchAll(/style=\{\{([\s\S]*?)\}\}/g)].map((m) => m[1]).concat(held).join(' ');
    // An error may colour the edge.
    return /background|\bborder(?!Color:[^,}]*--error)/i.test(style) ? [`${file}:${line}`] : [];
  }));
  assert.deepEqual(wrong, []);
});

test('no page rule paints a field', () => {
  const wrong = FILES.flatMap(({ file, text }) => [...text.matchAll(/([^{}`;]*\b(?:input|select|textarea)\b[^{}`]*)\{([^{}]*)\}/g)]
    .filter((m) => /(?:^|;)\s*(?:border|background)[\w-]*\s*:/.test(m[2]) && /\.deft-/.test(m[1]))
    // The record writing surface is lines on paper: its inputs carry no field class, and each line carries the edge.
    .filter((m) => !(m[1].includes('[data-record-surface]') && !/\bselect\b/.test(m[1])))
    .map((m) => `${file}:${lineOf(text, m.index!)} ${m[1].trim()}`));
  assert.deepEqual(wrong, []);
});

test('a button with a colour of its own says what it looks like off', () => {
  const wrong = FILES.flatMap(({ file, text }) => tags(text, 'button')
    .filter(({ tag }) => /\bdeft-btn\b[^"'`]*\btext-\[var\(--(?:primary|danger|error)\)\]/.test(tag) && !/disabled:text-/.test(tag))
    .map(({ line }) => `${file}:${line}`));
  assert.deepEqual(wrong, []);
});

test('a page with a title of its own leaves the top line empty', () => {
  const titled = ['components/modules/module-workspace.tsx', 'app/(app)/modules/[slug]/[collectionKey]/[recordId]/page.tsx', 'app/(app)/settings/apps/apps-client.tsx'];
  assert.deepEqual(titled.filter((file) => /useSetPageContext/.test(readFileSync(SRC + file, 'utf8'))), []);
});

test('the Apps title is on a phone too', () => {
  const header = /<header[^>]*><h1[^>]*>Apps</.exec(readFileSync(SRC + 'app/(app)/settings/apps/apps-client.tsx', 'utf8'));
  assert.ok(header, 'the header is found');
  assert.doesNotMatch(header[0], /sr-only/);
});

test('a plain edge is never left in the text colour', () => {
  const wrong = FILES.flatMap(({ file, text }) => tags(text, '[A-Za-z][\\w.]*')
    .filter(({ tag }) => /(?:^|[\s"'`])border(?:-[tblrxy])?(?=$|[\s"'`])/.test(tag))
    .filter(({ tag }) => /\bborder-border\b/.test(tag) || !/\bborder(?:-[tblrxy])?-(?:\[|current|transparent)|border(?:Top|Bottom|Left|Right)?(?:Color)?:/.test(tag))
    .map(({ line }) => `${file}:${line}`));
  assert.deepEqual([...new Set(wrong)], []);
});

test('the results have a heading of their own, and a tile is not named twice', () => {
  const explorer = FILES.find((f) => f.file === 'components/modules/module-record-explorer.tsx')!.text;
  assert.doesNotMatch(explorer, /<h2[^>]*>\s*\{collection\.name\}/);
  const tiles = FILES.find((f) => f.file === 'components/apps/home/app-tiles.tsx')!.text;
  assert.doesNotMatch(tiles, /<article[^>]*aria-label/);
});

test('every tile state has a shape of its own beside its word', () => {
  const shapes = (['on', 'off', 'review', 'failed'] as const).map((tone) => {
    const html = render(<StatusPill tone={tone}>word</StatusPill>);
    assert.match(html, /aria-hidden="true"/);
    return /<svg[^>]*class="([^"]*)"/.exec(html)?.[1] ?? `none:${tone}`;
  });
  assert.equal(new Set(shapes).size, 4, shapes.join(' | '));
  assert.deepEqual(shapes.filter((shape) => shape.startsWith('none')), []);
});

test('an installed package says its state with a shape and the fixed status colours', () => {
  for (const [state, pair] of [['active', 'done'], ['disabled', 'neutral'], ['failed', 'blocked'], ['staged', 'review']] as const) {
    const html = render(<AppInstallationStatus state={state} />);
    assert.match(html, new RegExp(`color:var\\(--status-${pair}-fg\\)`), state);
    assert.match(html, /<svg[^>]*aria-hidden="true"/, state);
  }
});
