import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import createDOMPurify from 'dompurify';
import { onlyKnownAddresses } from '../../../api/src/lib/web-answer-links.js';
import { isExternalHttpHref, sanitizeHtml, sanitizeInlineStyle, type SanitizeWindowLike } from './sanitize';
import { standupHtml } from '../app/(app)/dashboard/lib/standup-html';
import { decorateSpaceChatHtml, formatChatInline, linkifyChatTaskReferences } from './chat-links';
import { escapeChatCode, splitChatMarkdownBlocks } from './chat-markdown-blocks';
import { broadcastMentionOptions, supportsChatBroadcasts } from './mention-suggestions';

// ── A real DOM in Node ──────────────────────────────────────────────────
// domino ships with turndown, a direct dependency of @deft/web. Two small
// adapters let DOMPurify run on it: a DOMParser (domino has none), and
// Node/Element prototypes whose accessors read through to each node,
// because domino defines nodeName, parentNode and friends on subclasses.

const requireFromTurndown = createRequire(createRequire(import.meta.url).resolve('turndown/package.json'));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domino = requireFromTurndown('@mixmark-io/domino') as any;

const ORIGIN = 'https://deft.example';

function createTestWindow(): SanitizeWindowLike {
  const real = domino.createWindow('', `${ORIGIN}/chat`);
  const sample = real.document.createElement('div');
  const readThrough = () => {
    const prototype = new Proxy(Object.create(null), {
      getOwnPropertyDescriptor(_target, property) {
        if (typeof property !== 'string') return undefined;
        if (typeof sample[property] === 'function') {
          return {
            configurable: true, enumerable: false, writable: true,
            value(this: Record<string, (...args: unknown[]) => unknown>, ...args: unknown[]) { return this[property]!(...args); },
          };
        }
        return { configurable: true, enumerable: false, get(this: Record<string, unknown>) { return this[property]; } };
      },
      getPrototypeOf: () => null,
    });
    function View() {}
    View.prototype = prototype;
    return View;
  };
  class TestDOMParser {
    parseFromString(html: string) {
      const doc = real.document.implementation.createHTMLDocument('');
      doc.body.innerHTML = html;
      return doc;
    }
  }
  return {
    document: real.document,
    location: real.location,
    Node: readThrough(),
    Element: readThrough(),
    DocumentFragment: real.DocumentFragment,
    HTMLTemplateElement: real.HTMLTemplateElement,
    NodeFilter: real.NodeFilter,
    NamedNodeMap: real.NamedNodeMap,
    HTMLFormElement: real.HTMLFormElement,
    DOMParser: TestDOMParser,
  } as unknown as SanitizeWindowLike;
}

const win = createTestWindow();

// The configuration sanitizeHtml used before these rules, for comparison.
const ALLOWED_TAGS = [
  'p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'blockquote',
  'ul', 'ol', 'li', 'a', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'span', 'div', 'img', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'hr', 'sub', 'sup', 'mark',
];
const ALLOWED_ATTR = [
  'href', 'target', 'rel', 'class', 'style', 'src', 'alt', 'title',
  'data-mention-id', 'data-mention-name', 'data-type',
  'colspan', 'rowspan',
  'data-deft-ref-kind', 'data-deft-ref-id',
];
const reference = createDOMPurify(win);
const previousSanitize = (html: string) => reference.sanitize(html, { ALLOWED_TAGS, ALLOWED_ATTR, ALLOW_DATA_ATTR: false });

function parse(html: string) {
  const container = win.document.createElement('div');
  container.innerHTML = html;
  return container;
}

// ── Renderers as they are written today ─────────────────────────────────

// Mirrors renderSimpleMarkdown in app/(app)/dashboard/page.tsx.
function renderDashboardMarkdown(text: string): string {
  if (!text) return '';
  let html = text
    .replace(/```(\w*)\n([\s\S]*?)```/g, '<pre><code>$2</code></pre>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/^### (.+)$/gm, '<h3 style="font-size:13px;font-weight:600;margin:8px 0 3px">$1</h3>')
    .replace(/^## (.+)$/gm, '<h2 style="font-size:14px;font-weight:600;margin:10px 0 4px">$1</h2>')
    .replace(/^- (.+)$/gm, '<li>$1</li>')
    .replace(/^\d+\. (.+)$/gm, '<li>$1</li>')
    .replace(/((?:<li>.*<\/li>\n?)+)/g, '<ul style="list-style:disc;padding-left:20px;margin:4px 0">$1</ul>')
    .replace(/^> (.+)$/gm, '<blockquote class="deft-quote">$1</blockquote>')
    .replace(/\n\n/g, '</p><p>')
    .replace(/\n/g, '<br/>');
  if (!html.startsWith('<')) html = '<p>' + html + '</p>';
  return html;
}

// Mirrors renderSimpleMarkdown in components/space-chat.tsx and components/thread-panel.tsx.
function renderChatMarkdown(text: string): string {
  if (!text) return '';
  const inlineFormat = (value: string) => formatChatInline(value);
  const htmlParts: string[] = [];
  for (const block of splitChatMarkdownBlocks(text)) {
    if (block.kind === 'code') {
      htmlParts.push(`<pre style="background:var(--surface-container-low);border-radius:6px;padding:12px 16px;font-family:var(--font-mono);font-size:0.75rem;line-height:1.5;margin:8px 0;overflow-x:auto"><code>${escapeChatCode(block.text)}</code></pre>`);
      continue;
    }
    const trimmed = block.text.trim();
    if (!trimmed) continue;
    const lines = trimmed.split('\n');
    const allListItems = lines.every(l => /^[-*] /.test(l.trim()) || /^\d+\. /.test(l.trim()));
    if (allListItems && lines.length > 0) {
      const isOrdered = /^\d+\. /.test(lines[0]!.trim());
      const tag = isOrdered ? 'ol' : 'ul';
      const items = lines.map(l => `<li>${inlineFormat(l.trim().replace(/^[-*] |^\d+\. /, ''))}</li>`).join('');
      htmlParts.push(`<${tag} style="list-style:${isOrdered ? 'decimal' : 'disc'};padding-left:20px;margin:4px 0">${items}</${tag}>`);
      continue;
    }
    const h2Match = trimmed.match(/^## (.+)$/);
    if (h2Match) { htmlParts.push(`<h2 style="font-size:15px;font-weight:600;margin:12px 0 6px">${inlineFormat(h2Match[1]!)}</h2>`); continue; }
    const h3Match = trimmed.match(/^### (.+)$/);
    if (h3Match) { htmlParts.push(`<h3 style="font-size:14px;font-weight:600;margin:10px 0 4px">${inlineFormat(h3Match[1]!)}</h3>`); continue; }
    if (trimmed.startsWith('> ')) {
      const quoteContent = lines.map(l => l.replace(/^> ?/, '')).join('<br/>');
      htmlParts.push(`<blockquote class="deft-quote">${inlineFormat(quoteContent)}</blockquote>`);
      continue;
    }
    htmlParts.push(`<p style="margin:0 0 8px 0">${lines.map(l => inlineFormat(l)).join('<br/>')}</p>`);
  }
  return htmlParts.join('');
}

test('chat preserves task IDs and broadcasts in links and code while decorating ordinary text', () => {
  const html = '<p><a href="/docs/@here#OPS-1"><strong>@all #OPS-2</strong></a> '
    + '<code>@here #OPS-3</code> @all #OPS-4</p><pre>@all #OPS-5</pre>';
  const root = parse(sanitizeHtml(decorateSpaceChatHtml(html, true, win.document), win));
  assert.equal(root.querySelector('a')?.getAttribute('href'), '/docs/@here#OPS-1');
  assert.equal(root.querySelector('a')?.innerHTML, '<strong>@all #OPS-2</strong>');
  assert.equal(root.querySelector('code')?.innerHTML, '@here #OPS-3');
  assert.equal(root.querySelector('pre')?.innerHTML, '@all #OPS-5');
  assert.equal(root.querySelector('p > span')?.textContent, '@all');
  assert.equal(root.querySelector('a[href="/tasks?task=OPS-4"]')?.textContent, 'OPS-4');
});

test('a task key becomes a link when its prefix has digits, and a date or a number does not', () => {
  const hrefs = (html: string) => Array.from(parse(sanitizeHtml(html, win)).querySelectorAll('a'), node => node.getAttribute('href'));
  assert.deepEqual(hrefs(decorateSpaceChatHtml('<p>#BCN-11 #B2B-3 #3D-7 #2026-12 #ABCDEFG-1</p>', false, win.document)),
    ['/tasks?task=BCN-11', '/tasks?task=B2B-3', '/tasks?task=3D-7']);
  assert.deepEqual(hrefs(linkifyChatTaskReferences('BCN-11 B2B-3 2026-12 ABCDEFG-1')), ['/tasks?task=BCN-11', '/tasks?task=B2B-3']);
});

test('agent chats omit broadcast suggestions and highlighting while channels keep both', () => {
  function chat(spaceType: string) {
    const broadcasts = supportsChatBroadcasts(spaceType);
    const html = decorateSpaceChatHtml('<p>@here @all #OPS-1</p>', broadcasts, win.document);
    const root = parse(sanitizeHtml(html, win));
    assert.equal(root.querySelector('a')?.textContent, 'OPS-1');
    return {
      options: broadcastMentionOptions('', { directMessage: !broadcasts }),
      highlights: Array.from(root.querySelectorAll('span'), node => node.textContent),
    };
  }
  assert.deepEqual(chat('agent_conversation'), { options: [], highlights: [] });
  assert.deepEqual(chat('public'), { options: ['here', 'all'], highlights: ['@here', '@all'] });
});

// Mirrors the HTML message branch of renderContent in components/thread-panel.tsx.
function decorateThreadHtml(text: string): string {
  return text
    .replace(/&lt;@([^|]+)\|([^&]+)&gt;/g,
      '<span class="px-1 py-0.5 rounded text-[13px] font-medium" style="background:var(--accent-subtle);color:var(--primary)">@$2</span>')
    .replace(/<@([^|]+)\|([^>]+)>/g,
      '<span class="px-1 py-0.5 rounded text-[13px] font-medium" style="background:var(--accent-subtle);color:var(--primary)">@$2</span>');
}

// ── Output of existing renderers is unchanged ───────────────────────────

const unchangedCases: Array<[string, string]> = [
  ['dashboard standup markdown', renderDashboardMarkdown([
    '## Standup',
    '### Yesterday',
    '- Shipped **ENG-12** for the board',
    '- Reviewed *release notes*',
    '1. Pair on search',
    '2. Close `ENG-14`',
    '> Waiting on design review',
    '',
    '```ts',
    'const total = a + b;',
    '```',
    'Plain closing line',
  ].join('\n'))],
  ['chat markdown blocks', renderChatMarkdown([
    '## Plan',
    '### Next steps',
    '- one **bold** item\n- two [Guide](https://docs.example.com/guide)',
    '1. first\n2. second [Board](/tasks?task=ENG-7)',
    '> quoted *note*\n> second quoted line',
    'Plain line\nsecond line with `inline code` and ~~old text~~',
    '```\nconst ok = 1 < 2 && 3 > 2;\n```',
  ].join('\n\n'))],
  ['space chat mentions, task chips and broadcast mentions', decorateSpaceChatHtml(
    '<p>Hi &lt;@u_1|Riley Chen&gt; and <@u_2|Sam>, see #ENG-42 and #OPS-7 before standup @here, @all and @channel.</p>', true, win.document,
  )],
  ['thread panel mentions', decorateThreadHtml('<p>Thanks &lt;@u_1|Riley Chen&gt; and <@u_2|Sam></p>')],
  ['inline chat formatting with task links', linkifyChatTaskReferences(formatChatInline(
    'See ENG-9, the [guide](https://docs.example.com/guide), the [board](/tasks?task=ENG-1), **now** *soon* ~~later~~ and `ENG-3`',
  ))],
  ['TipTap paragraph, list and table markup', '<h1>Notes</h1><p><strong>Bold</strong> <em>soft</em> <mark>marked</mark></p><ul><li><p>Item</p></li></ul><table><tbody><tr><th colspan="1" rowspan="1"><p>Head</p></th></tr><tr><td colspan="1" rowspan="1"><p>Cell</p></td></tr></tbody></table><hr>'],
];

for (const [name, html] of unchangedCases) {
  test(`existing markup is unchanged: ${name}`, () => {
    const expected = previousSanitize(html);
    assert.ok(expected.length > 0);
    assert.equal(sanitizeHtml(html, win), expected);
  });
}

test('the chat renderers keep every presentation declaration they write', () => {
  const html = sanitizeHtml(renderChatMarkdown('## Plan\n\n```\nx\n```\n\n> quote'), win);
  const root = parse(html);
  assert.equal(root.querySelector('h2')!.getAttribute('style'), 'font-size:15px;font-weight:600;margin:12px 0 6px');
  assert.equal(root.querySelector('pre')!.getAttribute('style'), 'background:var(--surface-container-low);border-radius:6px;padding:12px 16px;font-family:var(--font-mono);font-size:0.75rem;line-height:1.5;margin:8px 0;overflow-x:auto');
  // 170: a quote is the shared soft panel (.deft-quote), with no bar on its edge.
  assert.equal(root.querySelector('blockquote')!.getAttribute('class'), 'deft-quote');
  assert.equal(root.querySelector('blockquote')!.getAttribute('style'), null);
});

// ── Links ───────────────────────────────────────────────────────────────

test('struck-through words stay struck through, as the message box and Markdown write them', () => {
  const win = createTestWindow();
  assert.equal(sanitizeHtml('<p>Meet <s>Monday</s> Tuesday</p>', win), '<p>Meet <s>Monday</s> Tuesday</p>');
  assert.equal(sanitizeHtml('<blockquote><p><s onclick="x()">Monday</s></p></blockquote>', win), '<blockquote><p><s>Monday</s></p></blockquote>');
  assert.equal(sanitizeHtml(formatChatInline('~~Monday~~ Tuesday'), win), '<del>Monday</del> Tuesday');
});

test('external http and https links always open in a new tab', () => {
  const html = sanitizeHtml([
    '<a href="https://docs.example.com/guide">plain</a>',
    '<a href="http://docs.example.com/guide" target="_self">self</a>',
    '<a href="https://docs.example.com/guide" target="_top" rel="nofollow">top</a>',
    '<a href=" https://other.example/page " rel="noopener">padded</a>',
  ].join(''), win);
  const anchors = Array.from(parse(html).querySelectorAll('a')) as Element[];
  assert.equal(anchors.length, 4);
  for (const anchor of anchors) {
    assert.equal(anchor.getAttribute('target'), '_blank', anchor.textContent ?? '');
    assert.equal(anchor.getAttribute('rel'), 'noopener noreferrer', anchor.textContent ?? '');
  }
});

test('in-app links keep same-tab navigation', () => {
  const cases = [
    '<a href="/tasks?task=ENG-42" target="_blank">route</a>',
    '<a href="/knowledge?slug=overview" target="_top" rel="noopener">wiki</a>',
    '<a href="#details" target="_blank">hash</a>',
    '<a href="?view=board" target="_blank">query</a>',
    '<a href="tasks" target="_blank">relative</a>',
    '<a href="https://deft.example/tasks?task=ENG-42" target="_blank" rel="noopener noreferrer">same origin</a>',
    '<a href="mailto:team@example.com" target="_blank">mail</a>',
    '<a target="_blank" rel="noopener">no href</a>',
    '<a href="/people/u_1" data-mention-id="u_1" data-type="mention" target="_blank">@Riley</a>',
  ];
  const html = sanitizeHtml(cases.join('') + decorateSpaceChatHtml('<p>#ENG-42</p>', true, win.document), win);
  const anchors = Array.from(parse(html).querySelectorAll('a')) as Element[];
  assert.equal(anchors.length, cases.length + 1);
  for (const anchor of anchors) {
    assert.equal(anchor.hasAttribute('target'), false, anchor.textContent ?? '');
    assert.equal(anchor.hasAttribute('rel'), false, anchor.textContent ?? '');
  }
  assert.equal(anchors[0]!.getAttribute('href'), '/tasks?task=ENG-42');
  assert.equal(anchors.at(-1)!.getAttribute('href'), '/tasks?task=ENG-42');
});

test('isExternalHttpHref compares against the current origin', () => {
  assert.equal(isExternalHttpHref('https://docs.example.com/guide', ORIGIN), true);
  assert.equal(isExternalHttpHref('HTTP://docs.example.com', ORIGIN), true);
  assert.equal(isExternalHttpHref('http://deft.example/tasks', ORIGIN), true);
  assert.equal(isExternalHttpHref('https://deft.example/tasks', ORIGIN), false);
  assert.equal(isExternalHttpHref('https://deft.example/tasks', `${ORIGIN}/chat`), false);
  assert.equal(isExternalHttpHref('https://deft.example/tasks'), true);
  assert.equal(isExternalHttpHref('https://deft.example/tasks', 'not an origin'), true);
  assert.equal(isExternalHttpHref('/tasks?task=ENG-1', ORIGIN), false);
  assert.equal(isExternalHttpHref('//docs.example.com', ORIGIN), true);
  assert.equal(isExternalHttpHref('//deft.example/tasks', ORIGIN), false);
  assert.equal(isExternalHttpHref('mailto:team@example.com', ORIGIN), false);
  assert.equal(isExternalHttpHref('https://', ORIGIN), false);
  assert.equal(isExternalHttpHref('', ORIGIN), false);
});

// ── Inline style ────────────────────────────────────────────────────────

test('unsupported layout declarations are removed and presentation survives', () => {
  const html = sanitizeHtml(
    '<p style="position:fixed;top:0;z-index:100;color:var(--accent);margin:-16px;opacity:0;pointer-events:none;background-image:url(/img.png);font-size:14px;color:red !important">Note</p>'
    + '<span style="position:fixed;z-index:10;margin:-8px">Only layout</span>',
    win,
  );
  const root = parse(html);
  assert.equal(root.querySelector('p')!.getAttribute('style'), 'color:var(--accent);font-size:14px');
  assert.equal(root.querySelector('span')!.hasAttribute('style'), false);
  assert.equal(root.querySelector('span')!.textContent, 'Only layout');
});

test('resized table widths and TipTap colgroup/colwidth markup are kept including wide multi-column tables', () => {
  const html = sanitizeHtml(
    '<table style="min-width: 1200px"><colgroup><col style="width: 400px"><col style="width: 400px"><col style="width: 400px"></colgroup><tbody><tr>'
      + '<th colspan="1" rowspan="1" colwidth="400" style="width: 400px">a</th>'
      + '<td colspan="1" rowspan="1" colwidth="400,400" style="width: 800px">b</td>'
      + '<td colspan="1" rowspan="1" colwidth="invalid"><span colwidth="400">c</span></td>'
      + '</tr></tbody></table>',
    win,
  );
  const root = parse(html);
  assert.equal(root.querySelector('table')!.getAttribute('style'), 'min-width:1200px');
  const cols = Array.from(root.querySelectorAll('colgroup > col')) as Element[];
  assert.deepEqual(cols.map(col => col.getAttribute('style')), ['width:400px', 'width:400px', 'width:400px']);
  assert.equal(root.querySelector('th')!.getAttribute('colwidth'), '400');
  const cells = Array.from(root.querySelectorAll('td')) as Element[];
  assert.equal(cells[0]!.getAttribute('colwidth'), '400,400');
  assert.equal(cells[1]!.hasAttribute('colwidth'), false);
  assert.equal(root.querySelector('span')!.hasAttribute('colwidth'), false);
});

test('sanitizeInlineStyle keeps supported presentation values', () => {
  const kept = [
    'color:#1a2b3c', 'color:#abcd', 'color:rgb(0, 128, 255)', 'background:rgba(212,168,83,0.15)',
    'background-color:transparent', 'border-color:currentColor', 'background:var(--accent-subtle)',
    'font-size:13px', 'font-size:0.75rem', 'font-weight:600', 'font-style:italic',
    'font-family:var(--font-mono)', 'font-family:system-ui, sans-serif', 'line-height:1.55', 'line-height:normal',
    'text-decoration:line-through', 'text-align:center', 'vertical-align:middle', 'list-style:decimal',
    'list-style-type:square', 'padding:1px 4px', 'padding-left:20px', 'margin:0 0 8px 0', 'margin:0 auto',
    'margin:8px 0 3px', 'border-radius:6px', 'border-left:3px solid var(--accent)', 'border:1px dashed rgba(0, 0, 0, 0.1)',
    'border:none', 'overflow-x:auto', 'width:50%', 'max-width:auto', 'white-space:pre-wrap',
  ];
  for (const declaration of kept) assert.equal(sanitizeInlineStyle(declaration), declaration, declaration);
  assert.equal(sanitizeInlineStyle(' Color : red ; ; font-size: 12px; '), 'color:red;font-size:12px');
});

test('sanitizeInlineStyle drops unsupported declarations', () => {
  const dropped = [
    'position:fixed', 'z-index:10', 'display:none', 'opacity:0', 'top:0', 'margin:-8px', 'padding:-1px',
    'background-image:url(/banner.png)', 'background:url(/banner.png)', 'font-size:14px !important',
    'width:calc(100% - 8px)', 'color:var(--accent, red)', 'color:var(accent)', 'color:rgb(300, 0, 0)',
    'color:rgba(0, 0, 0, 1.5)', 'color:#12345', 'color:hotpink', 'font-size:200px', 'font-size:-2px',
    'line-height:9', 'line-height:0', 'line-height:0.5', 'line-height:20px', 'line-height:150%', 'border:20px solid red', 'border:1px groove red', 'width:5000px', 'width:150%',
    'font-family:Georgia', 'font-family:"Inter"', 'color:red/* note */', 'color:@red', 'color:r\\65 d',
    'padding:1px 2px 3px 4px 5px', 'white-space:break-spaces', 'margin:0 0 8px 0 0',
  ];
  for (const declaration of dropped) assert.equal(sanitizeInlineStyle(declaration), '', declaration);
  assert.equal(sanitizeInlineStyle(`color:${'a'.repeat(201)}`), '');
  assert.equal(sanitizeInlineStyle(`color:red;${'x'.repeat(2001)}`), '');
});

test('padding on a part of a line stays a chip\'s; a block keeps its own', () => {
  const root = parse(sanitizeHtml('<p style="padding:12px 16px"><a style="padding:8em;color:red" href="https://example.com/">Plan</a>'
    + '<span style="padding:1px 4px">Chip</span><strong style="padding-top:2rem">Bold</strong></p><table><tbody><tr><td style="padding:1rem">Cell</td></tr></tbody></table>', win));
  const style = (tag: string) => root.querySelector(tag)!.getAttribute('style');
  assert.deepEqual(['p', 'a', 'span', 'strong', 'td'].map(style), ['padding:12px 16px', 'color:red', 'padding:1px 4px', null, 'padding:1rem']);
});

// ── Environment ─────────────────────────────────────────────────────────

test('only task previews allow callout and toggle markup, still without arbitrary attributes or controls', () => {
  const html = '<div data-callout="" data-emoji="💡" data-extra="x" onclick="bad()">Note</div>'
    + '<details open ontoggle="bad()"><summary>More</summary><kbd>Ctrl</kbd><input type="checkbox"></details>';
  const task = parse(sanitizeHtml(html, win, 'task-description'));
  assert.equal(task.querySelector('[data-callout]')?.getAttribute('data-emoji'), '💡');
  assert.equal(task.querySelector('details[open] summary')?.textContent, 'More');
  assert.equal(task.querySelector('kbd')?.textContent, 'Ctrl');
  assert.equal(task.querySelectorAll('[data-extra], [onclick], [ontoggle], input').length, 0);
  assert.equal(parse(sanitizeHtml(html, win)).querySelectorAll('details, summary, [data-callout], [data-emoji]').length, 0);
});

test('task previews keep editor classes only and never let imported styles hide the text', () => {
  const html = '<details class="deft-toggle fixed"><summary class="hidden deft-toggle-summary">Read</summary></details>'
    + '<p class="sr-only" style="color:transparent">One</p><div class="fixed inset-0 z-50" style="color:var(--surface)">Two</div>'
    + '<p aria-hidden="true" class="deft-unknown">Three</p><pre class="deft-code-block">Code</pre>';
  const task = parse(sanitizeHtml(html, win, 'task-description'));
  assert.deepEqual(Array.from(task.querySelectorAll('[class]'), node => node.className),
    ['deft-toggle', 'deft-toggle-summary', 'deft-code-block']);
  assert.equal(task.querySelectorAll('[style], [aria-hidden]').length, 0);
  assert.match(task.textContent ?? '', /OneTwoThree/);
});

test('messages keep the text classes the app writes and no layout classes, in both of their modes', () => {
  const html = '<p>hello team</p><div class="fixed inset-0 z-[9999] flex bg-[var(--background)]">'
    + '<a class="fixed inset-0 z-[9999] underline" href="https://pages.test/x">open</a></div>'
    + '<p class="hidden">One</p><p class="absolute -top-10 w-screen h-screen opacity-0 pointer-events-none sr-only">Two</p>'
    + '<blockquote class="deft-quote fixed">Three</blockquote><pre class="deft-code-block"><code class="deft-inline-code sticky">Four</code></pre>'
    + '<span class="px-1 py-0.5 rounded text-[13px] font-medium">@Riley</span>';
  for (const mode of [undefined, 'own-pictures'] as const) {
    const root = parse(sanitizeHtml(html, win, mode));
    assert.deepEqual(Array.from(root.querySelectorAll('[class]'), node => (node as Element).getAttribute('class')),
      ['underline', 'deft-quote', 'deft-code-block', 'deft-inline-code', 'px-1 py-0.5 rounded text-[13px] font-medium']);
    assert.match(root.textContent ?? '', /openOneTwoThreeFour@Riley/);
  }
});

/** A description as Google Docs writes it: all of it in one `<b>` that is not bold, each look on its own span. */
const GOOGLE_DOCS = '<b style="font-weight:normal;" id="docs-internal-guid-1"><p dir="ltr" style="line-height:1.38;margin-top:0pt;">'
  + '<span style="font-size:11pt;font-family:Arial,sans-serif;color:#000000;background-color:transparent;font-weight:400;font-style:normal;text-decoration:none;white-space:pre-wrap;">Plain </span>'
  + '<span style="color:#000000;font-weight:700;font-style:normal;text-decoration:none;">bold </span>'
  + '<span style="font-weight:400;font-style:italic;text-decoration:none;">italic </span>'
  + '<span style="font-weight:400;text-decoration:underline;-webkit-text-decoration-skip:none;">underlined </span>'
  + '<span style="font-weight:400;text-decoration:line-through;">struck </span>'
  + '<span style="font-weight:700;font-style:italic;text-decoration:underline line-through;">all</span></p></b>';

test('task previews show a Google Docs description as Google Docs does: its wrapper is not bold, and the looks of its text stay', () => {
  const task = parse(sanitizeHtml(GOOGLE_DOCS, win, 'task-description'));
  assert.equal(task.querySelector('b')?.getAttribute('style'), 'font-weight:normal');
  assert.deepEqual(Array.from(task.querySelectorAll('span'), node => [node.textContent, node.getAttribute('style')]), [
    ['Plain ', null], ['bold ', 'font-weight:bold'], ['italic ', 'font-style:italic'], ['underlined ', 'text-decoration:underline'],
    ['struck ', 'text-decoration:line-through'], ['all', 'font-weight:bold;font-style:italic;text-decoration:underline line-through'],
  ]);
  assert.equal(task.querySelector('p')?.hasAttribute('style'), false);
  // Bold that is meant stays bold.
  assert.equal(sanitizeHtml('<b>Yes</b> <strong style="color:red">yes</strong>', win, 'task-description'), '<b>Yes</b> <strong>yes</strong>');
});

test('task previews let no other style, address or script through with the looks of text', () => {
  const kept = 'font-weight:bold;font-style:italic;text-decoration:underline';
  const dropped = [
    'position:fixed', 'inset:0', 'top:0', 'z-index:99', 'display:none', 'visibility:hidden', 'opacity:0', 'color:transparent', 'font-size:0',
    'font:bold 0 serif', 'line-height:0', 'text-indent:-9999px', 'width:0', 'height:0', 'overflow:hidden', 'transform:scale(0)', 'white-space:nowrap',
    'background:url(https://outside.example/a.png)', 'background-image:url(//outside.example/a.png)', 'list-style-image:url(https://outside.example/a.png)',
    'cursor:url(https://outside.example/a.cur),auto', 'content:"x"', 'behavior:url(#default)', '-moz-binding:url(https://outside.example/x.xml#a)',
    'width:expression(alert(1))', '--look:url(https://outside.example/a.png)', 'animation:x 1s', 'pointer-events:none',
  ];
  for (const other of dropped) {
    const task = parse(sanitizeHtml(`<p style='${other};${kept};${other}'>Text</p><p style='${other}'>Text</p>`, win, 'task-description'));
    assert.deepEqual(Array.from(task.querySelectorAll('p'), node => node.getAttribute('style')), [kept, null], other);
  }
  const values = [
    'font-weight:url(https://outside.example/a)', 'font-weight:var(--x)', 'font-weight:normal', 'font-weight:0', 'font-style:url(javascript:alert(1))', 'font-style:var(--x)',
    'text-decoration:url(https://outside.example/a)', 'text-decoration:none', 'text-decoration:blink', 'font-weight', 'constructor:bold', '__proto__:bold',
  ];
  for (const value of values) {
    assert.equal(parse(sanitizeHtml(`<p style='${value}'>Text</p>`, win, 'task-description')).querySelector('p')?.hasAttribute('style'), false, value);
  }
  // Only the name of the look is kept, never the text around it.
  assert.equal(sanitizeHtml('<p style="text-decoration:underline wavy red 900px url(https://outside.example/a)">Text</p>', win, 'task-description'), '<p style="text-decoration:underline">Text</p>');
  const active = parse(sanitizeHtml('<b style="font-weight:normal" onclick="bad()"><script>bad()</script><style>p{display:none}</style><a href="javascript:bad()" style="font-weight:700">Link</a>'
    + '<img src="https://outside.example/a.png" alt="Photo" style="font-weight:700" onerror="bad()"></b>', win, 'task-description'));
  assert.equal(active.querySelectorAll('script, style, img, [onclick], [onerror], [href]').length, 0);
  assert.match(active.textContent ?? '', /Link.*Photo/);
});

test('task previews replace outside images with readable text and keep local images', () => {
  const html = '<img src="/logo.png"><img src="https://deft.example/page.png">'
    + '<img src="https://outside.example/image.png" alt="Diagram"><img src="//outside.example/photo.png" alt="Photo">'
    + '<img src="data:image/png;base64,AAAA"><img src="/local.png" srcset="https://outside.example/image.png 2x">';
  const task = parse(sanitizeHtml(html, win, 'task-description'));
  assert.deepEqual(Array.from(task.querySelectorAll('img'), image => image.getAttribute('src')),
    ['/logo.png', 'https://deft.example/page.png', '/local.png']);
  assert.equal(task.querySelectorAll('[srcset]').length, 0);
  assert.match(task.textContent ?? '', /Diagram.*Photo/);
});

// ── Pictures in an answer ───────────────────────────────────────────────

const answer = (html: string) => sanitizeHtml(html, win, 'own-pictures');
const pictureLink = (href: string, words: string) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${words}</a>`;

test('in an answer a picture from another site is a link with its description, or with the name of the site', () => {
  assert.equal(answer('<p>See <img src="https://pics.test/1.png?a=1&amp;b=2" alt=" a cat " title="x" class="y">.</p>'),
    `<p>See ${pictureLink('https://pics.test/1.png?a=1&amp;b=2', '[Image] a cat')}.</p>`);
  assert.equal(answer('<img src="http://www.pics.test:8080/1.png">'), pictureLink('http://www.pics.test:8080/1.png', '[Image] pics.test'));
  const long = 'word '.repeat(400).trim();
  assert.equal(answer(`<img src="https://pics.test/1.png" alt="${long}">`), pictureLink('https://pics.test/1.png', `[Image] ${long}`));
  assert.equal(answer('<img src="https://pics.test/1.png" alt="<b onclick=x()>bold</b>">'), pictureLink('https://pics.test/1.png', '[Image] &lt;b onclick=x()&gt;bold&lt;/b&gt;'));
});

test('in an answer a description that names another site is followed by the site of the link', () => {
  assert.equal(answer('<img src="https://pics.test/1.png" alt="bank.test">'), pictureLink('https://pics.test/1.png', '[Image] bank.test (pics.test)'));
  assert.equal(answer('<img src="https://pics.test/1.png" alt="pics.test">'), pictureLink('https://pics.test/1.png', '[Image] pics.test'));
});

test('in the standup a picture in Markdown is a link, like one in HTML, and code stays code', () => {
  const standup = (text: string) => answer(standupHtml(text));
  const cat = pictureLink('https://pics.test/1_a*b*.png', '[Image] a *cat*'.replaceAll('*', ''));
  assert.equal(standup('![a *cat*](https://pics.test/1_a*b*.png "Title")\n\nMore'), `<p>${cat}</p><p>More</p>`);
  assert.equal(standup('## Done\n- **One** ![](https://pics.test/2.png)'), '<h2 style="font-size:14px;font-weight:600;margin:10px 0 4px">Done</h2><br>'
    + `<ul style="list-style:disc;padding-left:20px;margin:4px 0"><li><strong>One</strong> ${pictureLink('https://pics.test/2.png', '[Image] pics.test')}</li></ul>`);
  assert.equal(standup('See ![a cat][r] and ![r].\n\n[r]: https://pics.test/3.png'),
    `<p>See ${pictureLink('https://pics.test/3.png', '[Image] a cat')} and ${pictureLink('https://pics.test/3.png', '[Image] r')}.</p>`);
  assert.equal(standup('[![a cat](https://pics.test/1.png)](https://pages.test/)'), `<p>${pictureLink('https://pages.test/', '[Image] a cat')}</p>`);
  assert.equal(standup('Two <img src="https://pics.test/4.png" alt="a dog"> ![ours](/api/files/1.png)'),
    `<p>Two ${pictureLink('https://pics.test/4.png', '[Image] a dog')} <img src="/api/files/1.png" alt="ours"></p>`);
  assert.equal(standup('![a cat](data:image/png;base64,AAAA)'), '<p>[Image] a cat</p>');
  assert.equal(standup('Use `![a cat](https://pics.test/1.png)`'), '<p>Use <code>![a cat](https://pics.test/1.png)</code></p>');
});

test('in an answer a name and password, an international name, a port and a bare "www." are named by their site', () => {
  for (const [address, site] of [['https://user:password@pics.test/1.png', 'pics.test'], ['https://bücher.test/1.png', 'xn--bcher-kva.test'],
    ['https://pics.test:65535/1.png', 'pics.test'], ['https://www./1.png', 'www.'], ['https://www.pics.test/1.png', 'pics.test']] as const) {
    assert.equal(answer(`<img src="${address}">`), pictureLink(address, `[Image] ${site}`));
  }
});

test('in an answer a picture in a heading, a table cell and a list is a link, and code stays code', () => {
  const picture = '<img src="https://pics.test/1.png" alt="a cat">', link = pictureLink('https://pics.test/1.png', '[Image] a cat');
  for (const [start, end] of [['<h2>See ', '</h2>'], ['<table><tbody><tr><td>', '</td></tr></tbody></table>'], ['<ul><li>one ', '</li></ul>']] as const) {
    assert.equal(answer(start + picture + end), start + link + end);
  }
  const code = '<pre><code>&lt;img src="https://pics.test/1.png"&gt; ![a cat](https://pics.test/1.png)</code></pre>';
  assert.equal(answer(code), code);
});

test('in an answer a picture inside a link leaves its words in that link', () => {
  assert.equal(answer('<a href="https://pages.test/"><strong><img src="https://pics.test/1.png" alt="a cat"></strong> <img src="https://pics.test/2.png"></a>'),
    pictureLink('https://pages.test/', '<strong>[Image] a cat</strong> [Image]'));
});

test('in an answer a picture whose address cannot be a link leaves its words', () => {
  for (const address of ['//pics.test/1.png', 'data:image/png;base64,AAAA', 'blob:https://pics.test/1', 'blob:https://deft.example/1', 'javascript:alert(1)', 'ftp://pics.test/1.png', 'https://', 'https://[pics/1.png', 'https://pics.test\\1.png', '']) {
    assert.equal(answer(`<img src="${address}" alt="a cat"> <img src="${address}">`), '[Image] a cat [Image]', address);
  }
  assert.equal(answer('<img alt="a cat">'), '[Image] a cat');
});

test('after a web search only a picture at an address that was found is a link in the answer', () => {
  const left = onlyKnownAddresses('<p><img src="https://pages.test/1.png" alt="found"> <img src="https://pics.test/1.png" alt="not found"> <img src="//pics.test/2.png"></p>',
    { pages: new Set(['https://pages.test/1.png']), ownHosts: ['deft.example'] });
  assert.equal(answer(left), `<p>${pictureLink('https://pages.test/1.png', 'found')} not found pics.test</p>`);
});

test('in an answer a picture of this Deft is shown', () => {
  const own = '<img src="/api/files/1.png" alt="ours"><img src="https://deft.example/api/files/2.png">';
  assert.equal(answer(own), own);
});

test('without a window the sanitizer returns an empty string', () => {
  assert.equal(typeof (globalThis as { window?: unknown }).window, 'undefined');
  assert.equal(sanitizeHtml('<p>hello</p>'), '');
});

test('repeat calls on one window give the same result', () => {
  const html = '<p style="color:var(--accent)">Hi <a href="/tasks?task=ENG-1">ENG-1</a></p>';
  assert.equal(sanitizeHtml(html, win), sanitizeHtml(html, win));
  assert.equal(sanitizeHtml(html, win), previousSanitize(html));
});
