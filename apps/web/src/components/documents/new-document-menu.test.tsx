import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createDocumentFromTemplate, NewDocumentMenu, TemplateGallery, type TemplateList } from './new-document-menu';
import { templateChoiceKey } from './template-gallery-dialog';

// The templates gallery (spec 5.5; plan Task M9; DOCS-UI U12b, design 3.11): a
// new document starts blank or from a built-in, workspace or personal
// template, from M1's GET /api/document-templates and
// POST /api/documents { drive_id, template }.

const BUILTIN: TemplateList['builtin'] = [
  { key: 'meeting_notes', title: 'Meeting notes' },
  { key: 'spec', title: 'Spec' },
  { key: 'one_on_one', title: '1:1' },
  { key: 'retro', title: 'Retro' },
  { key: 'proposal', title: 'Proposal' },
  { key: 'handbook_page', title: 'Handbook page' },
];
const TEMPLATES: TemplateList = {
  builtin: BUILTIN,
  workspace: [{ id: 'tpl-1', title: 'Incident review', drive_name: 'Engineering' }, { id: 'tpl-3', title: 'Launch checklist', drive_name: null }],
  personal: [],
};

// &amp; is unescaped last, so "&amp;quot;" decodes once to "&quot;" (never twice to '"').
const decode = (text: string) => text.replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const readable = (html: string) => decode(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
/** The accessible names of the gallery's buttons, in order. */
const buttonNames = (html: string) => [...html.matchAll(/<button[^>]*aria-label="([^"]*)"/g)].map((m) => decode(m[1]!));
const render = (props: Partial<Parameters<typeof TemplateGallery>[0]> = {}) =>
  renderToStaticMarkup(createElement(TemplateGallery, { templates: TEMPLATES, onPick: () => {}, ...props }));

test('the gallery cards are buttons named by title and description', () => {
  const names = buttonNames(render());
  assert.deepEqual(names, [
    'Blank document. An empty page.',
    'Meeting notes. Attendees, agenda, notes, decisions and action items.',
    'Spec. Summary, problem, goals, design and open questions.',
    '1:1. Check-in, topics, feedback and action items.',
    "Retro. What went well, what didn't, ideas and action items.",
    'Proposal. Overview, scope, timeline, pricing and next steps.',
    'Handbook page. Purpose, how it works, who to ask, with a table of contents.',
    'Incident review. From Engineering',
    'Launch checklist. From an open drive',
  ]);
  // An unknown built-in key keeps its title only.
  const unknown = buttonNames(render({ templates: { builtin: [{ key: 'later', title: 'Later' }], workspace: [], personal: [] } }));
  assert.ok(unknown.includes('Later'));
});

test('workspace cards say where they come from, and the empty personal section explains how to fill it', () => {
  const text = readable(render());
  assert.match(text, /Workspace templates.*Incident review From Engineering/);
  assert.match(text, /Your templates Save one of your own documents as a template to reuse it here\./);
  const noWorkspace = readable(render({ templates: { ...TEMPLATES, workspace: [] } }));
  assert.match(noWorkspace, /No workspace templates yet\. Open a document in an open drive and choose ⋯ › Save as template\./);
  const personal = buttonNames(render({ templates: { ...TEMPLATES, personal: [{ id: 'tpl-2', title: 'My weekly plan' }] } }));
  assert.ok(personal.includes('My weekly plan'));
});

test('the section labels are written in sentence case; the eyebrow class uppercases them', () => {
  const html = render();
  const headings = [...html.matchAll(/<h3 class="eyebrow[^"]*">([^<]*)<\/h3>/g)].map((m) => m[1]);
  assert.deepEqual(headings, ['Start blank', 'Built-in', 'Workspace templates', 'Your templates']);
  assert.doesNotMatch(html, /BUILT-IN/);
});

test('the grid, the 84 px thumbnails and the 390 px rows', () => {
  const html = render();
  assert.match(html, /class="grid gap-3 \[grid-template-columns:repeat\(auto-fill,minmax\(200px,1fr\)\)\]"/);
  // Phone: 64 px rows with a 72×52 thumbnail at the left; wider: a card with an 84 px thumbnail.
  assert.match(html, /<button[^>]*class="[^"]*\bh-16\b[^"]*\bsm:flex-col\b/);
  assert.match(html, /h-\[52px\] w-\[72px\][^"]*sm:h-\[84px\]/);
});

test('loading shows six skeleton cards and the blank card; an error keeps the blank card usable', () => {
  const loading = renderToStaticMarkup(createElement(TemplateGallery, { templates: undefined, onPick: () => {} }));
  assert.equal((loading.match(/class="skeleton /g) ?? []).length, 6);
  assert.deepEqual(buttonNames(loading), ['Blank document. An empty page.']);
  const failed = renderToStaticMarkup(createElement(TemplateGallery, { templates: undefined, error: true, onPick: () => {} }));
  assert.match(readable(failed), /Couldn't load templates\. You can still start blank\./);
  assert.match(failed, /<button(?![^>]*\sdisabled="")[^>]*aria-label="Blank document\. An empty page\."/);
});

test('creating: the picked card spins and says Creating…, the others are disabled; a refusal shows at the top', () => {
  const html = render({ creating: templateChoiceKey({ builtin: 'meeting_notes' }), refusal: 'You need edit access to this drive' });
  const picked = html.match(/<button[^>]*aria-label="Meeting notes\.[^"]*"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? '';
  assert.match(picked, /aria-busy="true"/);
  assert.match(picked, /Creating…/);
  assert.match(picked, /animate-spin/);
  assert.doesNotMatch(picked.match(/<button[^>]*>/)?.[0] ?? '', /\sdisabled=""/);
  const spec = html.match(/<button[^>]*aria-label="Spec\.[^"]*"[^>]*>/)?.[0] ?? '';
  assert.match(spec, /disabled=""/);
  const text = readable(html);
  assert.ok(text.indexOf('You need edit access to this drive') < text.indexOf('Start blank'), 'the refusal is at the top');
  assert.match(html, /role="alert"/);
});

test('the menu keeps one "New document" button, and "More ways to start" opens a dialog', () => {
  const html = renderToStaticMarkup(createElement(NewDocumentMenu, { driveId: 'drive-1', scope: 'org-1:user-a:s:0', disabled: false, onCreated: () => {} }));
  assert.equal((html.match(/>\s*(<svg[\s\S]*?<\/svg>)?\s*New document\s*</g) ?? []).length, 1);
  const chevron = html.match(/<button[^>]*aria-label="More ways to start"[^>]*>/)?.[0] ?? '';
  assert.match(chevron, /aria-haspopup="dialog"/);
  assert.match(chevron, /aria-expanded="false"/);
  // U9a review I2: both halves carry the shared control classes, so the coarse-pointer 44 px floor applies at every
  // width, and no min-h utility undercuts it.
  for (const name of ['New document', 'More ways to start']) {
    const tag = html.match(new RegExp(`<button[^>]*aria-label="${name}"[^>]*>`))?.[0] ?? '';
    assert.match(tag, /class="[^"]*\bdeft-control\b[^"]*\bdeft-control-md\b/, `${name} uses deft-control deft-control-md`);
    assert.doesNotMatch(tag, /min-h-\[/, `${name} has no min-h utility`);
  }
  // Controlled: the drive's empty state opens it.
  const controlled = renderToStaticMarkup(createElement(NewDocumentMenu, {
    driveId: 'drive-1', scope: 'org-1:user-a:s:0', disabled: false, onCreated: () => {}, galleryOpen: true, onGalleryOpenChange: () => {},
  }));
  assert.match(controlled.match(/<button[^>]*aria-label="More ways to start"[^>]*>/)?.[0] ?? '', /aria-expanded="true"/);
});

test('creating from a template posts the drive and the template, and answers the new id or a message', async () => {
  const sent: Array<{ path: string; body: unknown }> = [];
  const client = (status: number, body: unknown) => ({ post: async (path: string, payload?: unknown) => { sent.push({ path, body: payload }); return new Response(JSON.stringify(body), { status }); } });
  assert.deepEqual(await createDocumentFromTemplate(client(201, { document: { id: 'doc-1' } }), 'drive-1', { builtin: 'meeting_notes' }), { ok: true, id: 'doc-1' });
  assert.deepEqual(sent.at(-1), { path: '/api/documents', body: { drive_id: 'drive-1', template: { builtin: 'meeting_notes' } } });
  await createDocumentFromTemplate(client(201, { document: { id: 'doc-2' } }), 'drive-1', { document_id: 'tpl-1' });
  assert.deepEqual(sent.at(-1)?.body, { drive_id: 'drive-1', template: { document_id: 'tpl-1' } });
  await createDocumentFromTemplate(client(201, { document: { id: 'doc-3' } }), 'drive-1', null);
  assert.deepEqual(sent.at(-1)?.body, { drive_id: 'drive-1' }, 'blank');
  assert.deepEqual(await createDocumentFromTemplate(client(404, { error: 'Template not found', code: 'NOT_FOUND' }), 'drive-1', { document_id: 'gone' }),
    { ok: false, message: 'Template not found' });
});
