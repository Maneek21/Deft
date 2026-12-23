/**
 * The copy of a document made for people outside (lib/document-outside-copy.ts):
 * what stays, what is left out and that nothing of the workspace is in it.
 */
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getDocumentSchema } from '@deft/doc-schema';
import { embedFromAddress, embedNode } from '@deft/doc-schema/embeds';
import { MAX_COPY_DEPTH, outsideCopy, personIdsIn, workspaceHosts, type OutsideCopyInput, type OutsideNode } from '../src/lib/document-outside-copy.js';
import { ALL_NODES } from '../../../packages/doc-schema/test/fixtures.js';

type Json = OutsideCopyInput['content'];
const HOSTS = workspaceHosts(['https://work.example.com', 'https://api.example.com:8443', undefined, 'not a url']);
const base = { title: 'Plan', hosts: HOSTS, people: new Map([['user_42', 'Ana Ruiz']]), images: new Map([['file_123', { width: 640, height: 480, filename: 'roadmap.png' }]]) };
const copy = (content: Json[], more: Partial<OutsideCopyInput> = {}) => outsideCopy({ ...base, content: { type: 'doc', content }, ...more });
const p = (...content: Json[]): Json => ({ type: 'paragraph', attrs: { id: 'block-id-1' }, content });
const t = (text: string, ...marks: NonNullable<Json['marks']>): Json => (marks.length ? { type: 'text', text, marks } : { type: 'text', text });
const link = (href: unknown) => ({ type: 'link', attrs: { href, target: '_blank', title: 'secret title' } });
const words = (node: OutsideNode): string => node.type === 'text' ? node.text! : node.type === 'leftOut' ? '▢' : (node.content ?? []).map(words).join('');
const hrefs = (node: OutsideNode): string[] => [...(node.marks ?? []).flatMap((m) => m.href ?? []), ...(node.content ?? []).flatMap(hrefs)];

test('every block and mark of the editor is in the copy or shown as left out', () => {
  const made = outsideCopy({ ...base, content: ALL_NODES });
  const seen = new Set<string>();
  const visit = (node: OutsideNode) => { seen.add(node.type); node.marks?.forEach((m) => seen.add(m.type)); node.content?.forEach(visit); };
  visit(made.content);
  const schema = getDocumentSchema();
  for (const name of [...Object.keys(schema.nodes), ...Object.keys(schema.marks)]) {
    if (name === 'nativeMention' || name === 'taskView') assert.ok(!seen.has(name), name);
    else assert.ok(seen.has(name), `${name} is in the copy`);
  }
  assert.deepEqual(made.leftOut, [{ kind: 'task_view', count: 1 }]);
  assert.deepEqual(made.imageFileIds, ['file_123']);
  const text = JSON.stringify(made.content);
  assert.match(text, /Ask .*Ana Ruiz.* about it/);
  for (const secret of ['user_42', 'file_123', 'proj_1', 'nativeMention', '00000000-0000', '"id"', 'config']) assert.ok(!text.includes(secret), secret);
  assert.deepEqual(hrefs(made.content), ['https://example.com/plan']);
});

test('mentions: a person is a plain name, everything else is left out', () => {
  const made = copy([p(t('See '), ...['task', 'document', 'wiki_page'].map((kind) => ({ type: 'nativeMention', attrs: { kind, id: `${kind}_1` } })),
    { type: 'nativeMention', attrs: { kind: 'person', id: 'user_42' } }, { type: 'nativeMention', attrs: { kind: 'person', id: 'gone' } }, { type: 'nativeMention', attrs: { kind: 'odd', id: 'x_1' } })]);
  assert.equal(words(made.content), 'See ▢▢▢Ana Ruizsomeone▢');
  assert.deepEqual(made.leftOut, [{ kind: 'task', count: 1 }, { kind: 'document', count: 1 }, { kind: 'knowledge', count: 1 }, { kind: 'other', count: 1 }]);
  assert.ok(!/_1|gone/.test(JSON.stringify(made)));
  assert.deepEqual(personIdsIn({ type: 'doc', content: [p({ type: 'nativeMention', attrs: { kind: 'person', id: 'user_42' } }, { type: 'nativeMention', attrs: { kind: 'task', id: 'a' } })] }), ['user_42']);
});

test('a link into the workspace goes with its words, however it is written', () => {
  const cases: Array<[string, string]> = [
    ['/d/doc_1', 'document'], ['https://work.example.com/d/doc_1?x=1#y', 'document'], ['HTTPS://WORK.EXAMPLE.COM/f/f_1', 'file'], ['//work.example.com/drive/1', 'file'],
    ['/tasks?task=t_1', 'task'], ['https://work.example.com/chat/s_1?message=m_1', 'message'], ['/knowledge?slug=pay', 'knowledge'], ['https://api.example.com:8443/api/files/f_1', 'file'],
    ['https://work.example.com/dashboard', 'link'], ['d/doc_1', 'document'], ['  /d/doc_1', 'document'], ['/\\work.example.com/d/doc_1', 'document'], ['https://work.example.com./d/doc_1', 'document'],
    ['https://x@work.example.com/d/doc_1', 'document'], ['https://other.example.net/go?to=https%3A%2F%2Fwork.example.com%2Fd%2Fdoc_1', 'link'],
    ['https://other.example.net/go?to=https%253A%252F%252Fwork.example.com%252Fd', 'link'], ['/f/link#token_1', 'file'], ['/d-shared#token_1', 'link'], ['deft:task:t_1', 'link'],
    ['mailto:a@example.net?body=https%3A%2F%2Fwork.example.com%2Fd%2Fdoc_1', 'link'],
  ];
  for (const [href, kind] of cases) {
    const made = copy([p(t('a '), t('Secret ', link(href)), t('title', link(href), { type: 'bold' }), t(' z'))]);
    assert.equal(words(made.content), 'a ▢ z', href);
    assert.deepEqual(made.leftOut, [{ kind, count: 1 }], href);
    assert.ok(!/Secret|title"|doc_1|example/.test(JSON.stringify(made.content)), href);
  }
});

test('an address of the workspace carried by another address is found however it is encoded', () => {
  const inside = 'https://work.example.com/d/doc_1';
  const once = encodeURIComponent(inside);
  const twice = encodeURIComponent(once);
  const every = [...inside].map((c) => `%${c.charCodeAt(0).toString(16)}`).join('');
  for (const carried of [once, twice, encodeURIComponent(encodeURIComponent(twice)), Array.from({ length: 9 }).reduce<string>((value) => encodeURIComponent(value), inside), once.toLowerCase(), every,
    encodeURIComponent('HTTPS://Work.Example.COM/D/doc_1'), 'https%3a%2F%2fwork%2eexample%2Ecom%2Fd', inside]) {
    for (const href of [
      `https://other.example.net/go?note=100%&url=${carried}`, `https://other.example.net/go?url=${carried}&note=100%`, `https://other.example.net/go?note=%zz%E9%&url=${carried}`,
      `https://other.example.net/go?note=%E9${carried}`, `https://other.example.net/go?note=100%#url=${carried}`, `https://other.example.net/100%/${carried}`,
      `mailto:ana@example.net?subject=100%&body=${carried}`, `mailto:ana@example.net?body=50%25%20off%${carried}`,
    ]) {
      const made = copy([p(t('a '), t('Secret', link(href)), t(' z'))]);
      assert.equal(words(made.content), 'a ▢ z', href);
      assert.deepEqual(made.leftOut, [{ kind: 'link', count: 1 }], href);
      assert.ok(!/work|doc_1/i.test(JSON.stringify(made.content)), href);
    }
  }
  // A lone % does no harm of its own, and the address stays as it was written.
  const kept = ['https://other.example.net/go?note=100%&url=https%3A%2F%2Felsewhere.example.org%2Fd', 'https://other.example.net/caf%C3%A9?q=%25', 'mailto:ana@example.net?subject=100%'];
  assert.deepEqual(hrefs(copy([p(...kept.map((href) => t('x', link(href))))]).content), kept);
});

test('a very long encoded address is judged quickly', () => {
  const started = performance.now();
  const made = copy([p(t('Secret', link(`https://other.example.net/?x=${'%25'.repeat(200_000)}`)), t(' '), t(`,/d${',/tasks'.repeat(100_000)}`))]);
  assert.equal(made.leftOut.length, 0);
  assert.ok(performance.now() - started < 3000);
});

/** The paths of the web app's own pages (apps/web/src/app), with an id for each part that varies. */
function appPages(id: string): Array<{ path: string; varies: boolean }> {
  const root = fileURLToPath(new URL('../../web/src/app/', import.meta.url));
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).map((file) => file.replaceAll('\\', '/')).filter((file) => /(^|\/)page\.tsx$/.test(file)).map((file) => {
    const parts = file.split('/').slice(0, -1).filter((part) => !/^\(.*\)$/.test(part));
    return { path: `/${parts.map((part) => (part.startsWith('[') ? id : part)).join('/')}`, varies: parts.some((part) => part.startsWith('[')) };
  });
}

test('every page of the app with something of the workspace in its address is left out, typed as words or linked', () => {
  const id = '4b8c24e5-f25c-41a7-8e76-27ed5943dd7c';
  const pages = appPages(id).filter((page) => page.path !== '/');
  assert.ok(pages.length > 50 && pages.some((page) => page.path === `/d/${id}`) && pages.some((page) => page.path === '/d-shared'));
  for (const { path, varies } of pages) {
    for (const address of [...(varies ? [path] : []), `${path}?task=DEFT-7`, `${path}?x=1&id=${id}`, `${path}#token=abc`]) {
      const typed = copy([p(t(`go ${address} now`))]);
      assert.equal(words(typed.content), 'go ▢ now', address);
      const linked = copy([p(t('go '), t('Secret', link(address)), t(' now'))]);
      assert.equal(words(linked.content), 'go ▢ now', address);
      assert.deepEqual(typed.leftOut, linked.leftOut, address);
    }
  }
});

test('app paths typed as words: what they lead to is named, and a link outside goes with its secret part', () => {
  const id = '4b8c24e5-f25c-41a7-8e76-27ed5943dd7c';
  const token = 'aB3_-'.repeat(8) + 'xyz';
  const cases: Array<[string, string]> = [
    [`/tasks/${id}`, 'task'], ['/tasks?task=DEFT-7', 'task'], [`/tasks?project=${id}&view=board`, 'task'], [`/projects/${id}`, 'link'], [`/api/tasks/${id}`, 'task'],
    [`/api/drive-files/${id}/download`, 'file'], [`/api/files/${id}`, 'file'], [`/drive/${id}?folder=${id}`, 'file'], [`/f/link#${token}`, 'file'], [`/api/drives/${id}`, 'link'],
    [`/dms/${id}`, 'message'], [`/chat?space=${id}&message=${id}`, 'message'], [`/api/spaces/${id}/messages`, 'link'],
    [`/d-shared#${token}`, 'link'], [`/d/${id}?block=x`, 'document'], [`/api/documents/${id}`, 'document'], ['/knowledge?slug=salaries', 'knowledge'],
    [`/settings/agent-employees/${id}`, 'link'], [`/api/members/${id}`, 'link'], ['/TASKS?task=DEFT-7', 'task'],
  ];
  for (const [path, kind] of cases) {
    for (const [before, after] of [['go ', ' now'], ['see (', ') then'], ['', '']] as const) {
      const made = copy([p(t(`${before}${path}${after}`))]);
      assert.deepEqual(made.leftOut, [{ kind, count: 1 }], path);
      assert.ok(!/4b8c24e5|DEFT-7|aB3|salaries/.test(JSON.stringify(made.content)), path);
    }
    assert.deepEqual(copy([p(t('x', link(path)))]).leftOut, [{ kind, count: 1 }], path);
    assert.equal(copy([p(t('x'))], { title: `On ${path}` }).title, 'On Not part of this copy', path);
  }
  // Ordinary words with a slash, and paths that name nothing of the workspace.
  for (const kept of ['and/or, 24/7, /tasks and /settings/members, km/h', 'POST /api/orders?status=open', 'src/tasks?x=1', '~/projects/website', 'https://elsewhere.example.net/tasks?task=1', '/d/x', '/tasks/today']) {
    assert.equal(words(copy([p(t(kept))]).content), kept);
  }
});

test('an address of the workspace written as words is left out, also across marks and in code', () => {
  for (const content of [
    p(t('go https://work.exam'), t('ple.com/d/doc_1', { type: 'bold' }), t(' now')),
    p(t('go work.example.com/d/doc_1 now')),
    p(t('go [[deft:task:t_1]] now')),
    { type: 'codeBlock', attrs: { language: 'sh' }, content: [t('go https://api.example.com:8443/api/files/f_1 now')] },
    { type: 'heading', attrs: { level: 2 }, content: [t('go http://WORK.example.com now')] },
    p(t('go https://work.example.com/d/doc_1', link('https://elsewhere.example.net/')), t(' now')),
  ]) {
    const made = copy([content]);
    assert.equal(words(made.content), 'go ▢ now', JSON.stringify(content));
    assert.equal(made.leftOut.reduce((sum, item) => sum + item.count, 0), 1);
  }
  // A path of the app on its own, by the id in it.
  assert.equal(words(copy([p(t('go /d/4b8c24e5-f25c-41a7-8e76-27ed5943dd7c now'))]).content), 'go ▢ now');
  const kept = 'and/or /d/x, ana@work.example.com, homework.example.com and work.example.community';
  assert.equal(words(copy([p(t(kept))]).content), kept);
  assert.equal(copy([p(t('x'))], { title: 'Notes on https://work.example.com/d/doc_1' }).title, 'Notes on Not part of this copy');
  assert.equal(copy([p(t('x'))], { title: '  ' }).title, 'Untitled');
});

test('odd addresses: the words stay, the link does not', () => {
  for (const href of ['javascript:alert(1)', ' java\nscript:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:x', 'file:///etc/passwd', 'blob:https://x/1', 'ftp://x/y', 'http://', null, 7, { a: 1 }]) {
    const made = copy([p(t('words', link(href)))]);
    assert.equal(words(made.content), 'words', String(href));
    assert.deepEqual(hrefs(made.content), [], String(href));
    assert.deepEqual(made.leftOut, [{ kind: 'address', count: 1 }], String(href));
  }
  assert.deepEqual(hrefs(copy([p(t('a', link('https://bank.example.net@evil.example.org/x')), t('b', link('mailto:ana@example.net')), t('c', link('tel:+3412')), t('d', link('//cdn.example.net/x')))]).content),
    ['https://evil.example.org/x', 'mailto:ana@example.net', 'tel:+3412', 'https://cdn.example.net/x']);
  // A place in the document itself: only words.
  const inside = copy([p(t('Goals', link('#block-1')))]);
  assert.equal(words(inside.content), 'Goals');
  assert.deepEqual([hrefs(inside.content), inside.leftOut], [[], []]);
});

test('images: only those given, by number, without their file name', () => {
  const image = (attrs: Record<string, unknown>): Json => ({ type: 'image', attrs });
  const made = copy([
    image({ fileId: 'file_123', alt: 'Roadmap.png', title: 'Roadmap.png' }), image({ fileId: 'hidden_1', alt: 'Payroll' }), image({ src: 'https://tracker.example.net/a.gif', alt: 'Pixel' }),
    image({ fileId: 'file_123', alt: 'The road ahead' }), image({ fileId: 'file_123', alt: 'https://work.example.com/d/doc_1' }),
  ]);
  assert.deepEqual(made.content.content, [
    { type: 'image', attrs: { image: 0, width: 640, height: 480 } }, { type: 'leftOut' }, { type: 'leftOut' },
    { type: 'image', attrs: { image: 0, width: 640, height: 480, alt: 'The road ahead' } }, { type: 'image', attrs: { image: 0, width: 640, height: 480 } },
  ]);
  assert.deepEqual(made.imageFileIds, ['file_123']);
  assert.deepEqual(made.leftOut, [{ kind: 'image', count: 1 }, { kind: 'outside_image', count: 1 }]);
});

test('a Figma, YouTube or Loom block is its plain link, with its name as far as that may be outside', () => {
  const made = copy([
    embedNode(embedFromAddress('https://youtu.be/dQw4w9WgXcQ?t=90')!, 'Launch film'),
    embedNode(embedFromAddress('https://www.loom.com/share/0123456789abcdef0123456789abcdef')!, 'See https://work.example.com/d/doc_1'),
    { type: 'image', attrs: { src: 'deft-embed:other/https://tracker.example.net' } },
  ]);
  assert.deepEqual(made.content.content, [
    { type: 'paragraph', content: [{ type: 'text', text: 'Launch film', marks: [{ type: 'link', href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=90s' }] }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'See ', marks: [{ type: 'link', href: 'https://www.loom.com/share/0123456789abcdef0123456789abcdef' }] }, { type: 'leftOut' }] },
    { type: 'leftOut' },
  ]);
  assert.deepEqual([made.imageFileIds, made.leftOut], [[], [{ kind: 'document', count: 1 }, { kind: 'outside_image', count: 1 }]]);
});

test('hostile content: unknown blocks, attributes and depth never get through', () => {
  let deep: Json = p(t('bottom'));
  for (let i = 0; i < MAX_COPY_DEPTH + 5000; i += 1) deep = { type: 'blockquote', content: [deep] };
  const made = copy([
    { type: 'script', attrs: { src: 'x' }, content: [t('alert(1)')] },
    { type: 'heading', attrs: { level: 99, onclick: 'x' }, content: [t('<img src=x onerror=alert(1)>', { type: 'evil', attrs: { style: 'x' } })] },
    { type: 'callout', attrs: { emoji: '<script>alert(1)</script>' }, content: [p(t('c'))] },
    { type: 'codeBlock', attrs: { language: '"><script>' }, content: [t('x')] },
    { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', attrs: { colspan: 1e9, rowspan: -4, colwidth: ['x'], align: 'evil' }, content: [p(t('cell'))] }] }] },
    { type: 'orderedList', attrs: { start: 'x', type: 'evil' }, content: [{ type: 'listItem', content: [p(t('one'))] }] },
    deep,
  ]);
  const [script, heading, callout, code, table, list, nested] = made.content.content!;
  assert.deepEqual(script, { type: 'leftOut' });
  assert.deepEqual(heading, { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: '<img src=x onerror=alert(1)>' }] });
  assert.deepEqual(callout!.attrs, { emoji: '💡' });
  assert.equal(code!.attrs, undefined);
  assert.equal(table!.content![0]!.content![0]!.attrs, undefined);
  assert.equal(list!.attrs, undefined);
  assert.equal(words(nested!), '▢');
  assert.deepEqual(made.leftOut, [{ kind: 'other', count: 2 }]);
});

test('the same document gives the same copy', () => {
  assert.deepEqual(outsideCopy({ ...base, content: ALL_NODES }), outsideCopy({ ...base, content: ALL_NODES }));
});
