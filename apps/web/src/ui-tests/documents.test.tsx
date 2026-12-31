import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { DocumentHeader, EditedLine } from '../components/documents/document-header';
import { sendsComment } from '../components/documents/comments-panel';
import { SuggestionBanner } from '../components/documents/suggestion-banner';
import { SuggestionReviewBar, SuggestionReviewPanel } from '../components/documents/suggestion-review';
import { documentSuggestionKey } from '../components/documents/document-keys';
import { DOCUMENT_BODY_CLASS, DOCUMENT_COLUMN_CLASS } from '../lib/editor/document-body-class';
import { appStyles } from '../../test/mounted/app-styles';

// The document screens (170): what a person reads, and what must not be lost. documents-mounted.test.ts measures them in
// a browser.
const src = fileURLToPath(new URL('..', import.meta.url));
const read = (file: string) => readFileSync(path.join(src, file), 'utf8');
const noop = () => {};

const header = (over: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(DocumentHeader, {
  title: 'Checkout redesign',
  breadcrumb: [{ type: 'drive', id: 'd-eng', title: 'Engineering' }, { type: 'folder', id: 'f1', title: 'Specs' }, { type: 'document', id: 'doc-1', title: 'Checkout redesign' }],
  role: 'full', guest: false, driveKind: 'open', presence: [], status: null, isTemplate: false,
  onHistory: noop, onComments: noop, onShare: noop, onCopyLink: noop, onMove: noop, onToggleTemplate: noop, onDelete: noop,
  ...over,
}));
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>/g)].map((match) => match[0]);
const buttonNamed = (html: string, name: string) => buttons(html).find((tag) => tag.includes(`aria-label="${name}"`)) ?? '';
const current = (html: string) => /<span aria-current="page"[^>]*class="([^"]*)"/.exec(html)?.[1] ?? '';

test('the text of a document is 16 on 26 and a table cell 13 on 18 with a gutter, on screen only', async () => {
  const classes = DOCUMENT_BODY_CLASS.split(/\s+/).filter(Boolean);
  for (const name of ['deft-editor', 'deft-document-editor', 'min-h-[40vh]', 'outline-none']) assert.ok(classes.includes(name), name);
  const look = classes.filter((name) => !['deft-editor', 'deft-document-editor', 'min-h-[40vh]', 'outline-none'].includes(name));
  assert.ok(look.length > 0);
  // A checklist has no bullet before its boxes, on paper either. Nothing else is for print.
  const both = '[&_ul[data-type=taskList]]:list-none!';
  assert.ok(look.includes(both));
  for (const name of look) if (name !== both) assert.match(name, /^not-print:/, `${name}: print and PDF stay as they are`);
  const css = await appStyles(['src/lib/editor/document-body-class.ts']);
  for (const name of look) assert.ok(css.includes(`.${name.replace(/[^\w-]/g, (c) => `\\${c}`)}`), `Tailwind draws ${name}`);
  assert.match(css, /@media not print\s*\{[^}]*font-size: 16px !important/);
  assert.match(css, /line-height: 26px !important/);
  assert.ok(look.includes('not-print:[&_:is(td,th)]:px-2.5!'), 'cells have a side gutter');
  assert.ok(look.includes('not-print:[&_table]:text-[13px]!') && look.includes('not-print:[&_table]:leading-[18px]!'));
});

test('a line of a document is at most 75 characters wide, and the page uses that column', () => {
  // At 16px the face averages 7.5px a character or more, so 75 characters need at least 560px.
  const rem = Number(/max-w-\[calc\(([\d.]+)rem/.exec(DOCUMENT_COLUMN_CLASS)?.[1]);
  assert.ok(rem >= 33 && rem <= 35, `${rem}rem of text`);
  assert.match(read('components/documents/document-page.tsx'), /className=\{DOCUMENT_COLUMN_CLASS\}/);
});

test('the title shows once: the bar names the place, and the title only after the page has scrolled past it', () => {
  const resting = header({ titleInBar: false });
  assert.match(current(resting), /\bsr-only\b/, 'still the current page for a screen reader');
  assert.match(resting, /href="\/drive\/d-eng"/);
  assert.doesNotMatch(current(header({ titleInBar: true })), /sr-only/);
  assert.match(read('components/documents/document-page.tsx'), /titleInBar=\{/);
});

test('the bar keeps every control, with one quiet look', () => {
  const html = header();
  for (const name of ['Comments', 'History', 'Share', 'More actions']) assert.ok(buttonNamed(html, name), name);
  for (const name of ['Comments', 'History', 'Share']) assert.match(buttonNamed(html, name), /deft-btn-secondary/, name);
  assert.match(buttonNamed(html, 'More actions'), /deft-icon-button/);
  assert.doesNotMatch(html, /deft-btn-primary/);
  const viewer = header({ role: 'view' });
  assert.equal(buttonNamed(viewer, 'Share'), '');
  assert.equal(buttonNamed(viewer, 'History'), '');
});

test('the edited line shows the editor as a silent picture beside their name, and nobody when the name is hidden', () => {
  const at = new Date(Date.now() - 120_000).toISOString();
  const named = renderToStaticMarkup(createElement(EditedLine, { at, by: 'Ana Rao', editor: { kind: 'human', avatarUrl: null, isDefty: false } }));
  assert.match(named, /Edited 2m ago by Ana Rao/);
  assert.match(named, /data-avatar="person"/);
  assert.match(named, /aria-hidden="true"/);
  const agent = renderToStaticMarkup(createElement(EditedLine, { at, by: 'Scribe', editor: { kind: 'agent', avatarUrl: null, isDefty: false } }));
  assert.match(agent, /data-avatar="agent"/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(EditedLine, { at, by: null })), /data-avatar/);
});

test('Ctrl or Command with Enter sends a comment once; Enter alone, a picked name, composing, empty and busy do not', () => {
  const key = (over: Record<string, unknown> = {}) => ({ key: 'Enter', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, repeat: false, nativeEvent: { isComposing: false, keyCode: 13 }, ...over });
  const ready = { text: 'Looks right', busy: false, picking: false };
  assert.equal(sendsComment(key(), ready), true);
  assert.equal(sendsComment(key({ ctrlKey: false, metaKey: true }), ready), true);
  assert.equal(sendsComment(key({ ctrlKey: false }), ready), false, 'Enter adds a line');
  assert.equal(sendsComment(key({ ctrlKey: false, shiftKey: true }), ready), false);
  assert.equal(sendsComment(key({ key: 'a' }), ready), false);
  assert.equal(sendsComment(key({ repeat: true }), ready), false, 'a held key sends once');
  assert.equal(sendsComment(key({ nativeEvent: { isComposing: true, keyCode: 13 } }), ready), false);
  assert.equal(sendsComment(key({ nativeEvent: { isComposing: false, keyCode: 229 } }), ready), false);
  assert.equal(sendsComment(key(), { ...ready, picking: true }), false);
  assert.equal(sendsComment(key(), { ...ready, text: '  \n' }), false);
  assert.equal(sendsComment(key(), { ...ready, busy: true }), false);
});

test('a waiting suggestion is drawn as an agent edit: sand ground with a soft line all round (no edge bar), the agent\'s square, the same words and action', () => {
  const html = renderToStaticMarkup(createElement(SuggestionBanner, {
    suggestions: { mine: [{ id: 's1', status: 'pending', summary: null, created_at: '2026-12-01T10:00:00.000Z', expires_at: '2026-12-31T10:00:00.000Z', block_count: 2, agent_user_id: 'u-scribe' }], others: [] } as never,
    names: new Map([['u-scribe', 'Scribe']]), onReview: noop,
  }));
  // 170: .deft-agent-note is the --agent-edit-bg ground and a 1px --agent-edit-line all round, the same corner everywhere.
  assert.match(html, /class="deft-agent-note [^"]*\brounded-xl\b/);
  assert.doesNotMatch(html, /border-l-|rounded-[lr]-|--agent-edit-bar/);
  assert.match(html, /data-avatar="agent"/);
  assert.match(html, /Review changes/);
});

test('a suggestion under review says which agent made it and when, on a desktop and a phone; an agent the viewer cannot see is "an agent", and nobody is named too early', () => {
  const scope = 'org:viewer:session:0';
  const suggestion = {
    id: 's1', status: 'pending', asker: { id: 'viewer', name: 'Viewer' }, revision: 1, summary: 'Tighten the plan',
    blocks: [{ block_id: 'b1', before: null, after: { type: 'paragraph', content: [{ type: 'text', text: 'Ship it' }] }, conflict: false }],
    created_at: new Date(Date.now() - 5 * 60_000).toISOString(), expires_at: '2026-12-31T10:00:00.000Z',
  };
  const lines = [SuggestionReviewPanel, SuggestionReviewBar].map((Review) => [null, 'Scribe', undefined].map((agentName) => {
    const html = renderToStaticMarkup(createElement(SWRConfig, {
      value: { fallback: { [documentSuggestionKey(scope, 'doc1', 's1')!]: { suggestion } } },
    }, createElement(Review, { documentId: 'doc1', suggestionId: 's1', scope, agentName, unticked: new Set<string>(), onToggle: noop, onClose: noop, onSettled: noop } as never)));
    return /data-suggestion-byline=""[^>]*>([^<]*(?:<!-- -->[^<]*)*)</.exec(html)?.[1]?.split('<!-- -->').join('');
  }));
  assert.deepEqual(lines[0], ['From an agent · 5m ago', 'From Scribe · 5m ago', undefined]);
  assert.deepEqual(lines[1], lines[0], 'the same line on a phone');
});

test('a list in a document shows the chosen line the shared way and follows the arrow keys; fields have the shared edge', () => {
  for (const file of ['components/editor/native-mention-popup.tsx', 'components/editor/slash-menu-popup.tsx', 'components/editor/wiki-link-popup.tsx', 'components/documents/principal-picker.tsx']) {
    assert.match(read(file), /deft-option-chosen/, file);
    assert.match(read(file), /scrollIntoView\(\{ block: 'nearest' \}\)/, file);
  }
  assert.match(read('components/documents/principal-picker.tsx'), /const field = \{[^}]*--input-border/);
  assert.match(read('components/documents/inline-link-popover.tsx'), /aria-label="Link URL"\s*className="deft-input/);
  assert.doesNotMatch(read('components/documents/document-picker.tsx'), /disabled:opacity/);
});

test('a document is printed in the faces of 169: Inter with the same fall-backs, in weights the app still loads', async () => {
  const page = read('components/documents/document-page.tsx');
  const css = (await appStyles(['src/components/documents/document-page.tsx'])).replace(/\s+/g, ' ');
  const printed = [...css.matchAll(/@media print \{ ([^@]*?) \}(?= \})/g)].map((match) => match[1]!).join(' ');
  const root = /<main data-print-main="" className=\{`[^`]*\$\{PAPER_FACE\}/;
  assert.match(page, root, 'the whole page takes the faces');
  assert.match(printed, /--font-sans: ?'Inter', ?-apple-system, ?BlinkMacSystemFont, ?sans-serif/);
  assert.match(printed, /font-family: ?var\(--font-sans\)/);
  // The title has a face of its own on screen. On paper it takes the page's.
  assert.match(page, /deft-doc-title [^`]*\$\{PAPER_TITLE\}/);
  assert.match(printed, /font-family: ?inherit ?!important/);
  const globals = read('app/globals.css');
  assert.match(globals, /--font-mono: 'JetBrains Mono', 'Fira Code', monospace;/, 'code has the face it had');
  const layout = read('app/layout.tsx');
  for (const face of ['inter/400', 'inter/500', 'inter/600', 'inter/700', 'jetbrains-mono/400', 'jetbrains-mono/500']) assert.ok(layout.includes(`import '@fontsource/${face}.css';`), face);
});

// Files this part of the release owns. The suggestion card and the task view's pills are changed on their own branches.
const ELSEWHERE = new Set(['document-suggestion-card.tsx', 'task-view-pills.tsx']);
const FILES = [
  ...readdirSync(path.join(src, 'components/documents')).filter((name) => /\.tsx?$/.test(name) && !/\.test\./.test(name) && !ELSEWHERE.has(name)).map((name) => `components/documents/${name}`),
  ...readdirSync(path.join(src, 'components/editor')).filter((name) => /\.tsx?$/.test(name)).map((name) => `components/editor/${name}`),
  'components/protected-file.tsx', 'components/receipt-viewer.tsx', 'components/lightbox.tsx',
  'app/(app)/notes/page.tsx', 'app/(app)/d/[documentId]/page.tsx',
];

test('the document screens hold no text under 11px, no capitals by style, no browser question and no fallback colours', () => {
  for (const file of FILES) {
    const text = read(file);
    for (const match of text.matchAll(/text-\[([\d.]+)px\]/g)) {
      const px = Number(match[1]);
      assert.ok(px >= 11 && Number.isInteger(px), `${file}: ${match[0]}`);
    }
    assert.doesNotMatch(text, /\buppercase\b/, `${file}: capitals by style`);
    assert.doesNotMatch(text, /\bwindow\.(confirm|alert|prompt)\(/, `${file}: a browser question`);
    assert.doesNotMatch(text, /var\(--[\w-]+,\s*(#|rgba?\()/, `${file}: a colour beside its token`);
    assert.doesNotMatch(text, /\b(Sparkles?|Wand2?)\b/, `${file}: sparkles`);
    assert.doesNotMatch(text, /background: 'var\(--(primary|accent|error)\)'/, `${file}: a text colour as a fill`);
    // Caret colours are stored with a person's connection, so they stay plain values.
    if (file !== 'components/documents/document-page.tsx') assert.doesNotMatch(text, /['"(\s:]#[0-9a-fA-F]{6}\b/, `${file}: a raw colour`);
  }
});

test('views switch with the shared tabs and a delete uses the shared red button', () => {
  for (const file of ['components/documents/document-right-panel.tsx', 'components/documents/document-history-panel.tsx']) assert.match(read(file), /<SegmentedTabs\b/, file);
  for (const file of FILES) assert.doesNotMatch(read(file), /background: 'var\(--danger-fill\)'/, `${file}: use deft-btn-danger`);
});

test('no web component calls the retired PATCH /api/spaces/:spaceId/canvas endpoint', () => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'ui-tests' ? [] : walk(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : [];
  });
  for (const file of walk(src)) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /api\.patch\(\s*[`'"][^`'"]*\/api\/spaces\/[^`'"]*\/canvas/, `${path.relative(src, file)} still patches retired canvas endpoint`);
  }
});

test('the PDF viewer stands on the ground colours of the app', () => {
  const build = readFileSync(path.join(src, '../scripts/pdf-viewer/build.mjs'), 'utf8');
  const ground = (selector: string) => new RegExp(`\\n${selector} \\{[\\s\\S]*?--surface-lowest:\\s*(#[0-9A-Fa-f]{6})`).exec(read('app/globals.css'))?.[1]?.toLowerCase();
  const [light, dark] = [...build.matchAll(/--deft-pdf-bg:\s*(#[0-9A-Fa-f]{6})/g)].map((match) => match[1]!.toLowerCase());
  assert.equal(light, ground('\\.light'));
  assert.equal(dark, ground(':root'));
});
