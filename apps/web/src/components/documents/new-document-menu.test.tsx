import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createDocumentFromTemplate, NewDocumentMenu, TemplateGallery, type TemplateList } from './new-document-menu';

// The templates gallery (spec 5.5; plan Task M9): a new document starts blank
// or from a built-in, workspace or personal template, from M1's
// GET /api/document-templates and POST /api/documents { drive_id, template }.

const TEMPLATES: TemplateList = {
  builtin: [{ key: 'meeting_notes', title: 'Meeting notes' }, { key: 'spec', title: 'Spec' }, { key: 'retro', title: 'Retro' }],
  workspace: [{ id: 'tpl-1', title: 'Incident review', drive_name: 'Engineering' }],
  personal: [{ id: 'tpl-2', title: 'My weekly plan' }],
};

const readable = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

test('the gallery lists the built-in, workspace and personal templates, and a blank document', () => {
  const html = renderToStaticMarkup(createElement(TemplateGallery, { templates: TEMPLATES, busy: false, onPick: () => {} }));
  const text = readable(html);
  assert.match(text, /Blank document/);
  assert.match(text, /Built-in.*Meeting notes.*Spec.*Retro/);
  assert.match(text, /Workspace.*Incident review.*Engineering/);
  assert.match(text, /Yours.*My weekly plan/);
  // Sections with nothing in them are left out; a list not loaded yet says so.
  const builtInOnly = readable(renderToStaticMarkup(createElement(TemplateGallery, { templates: { builtin: TEMPLATES.builtin, workspace: [], personal: [] }, busy: false, onPick: () => {} })));
  assert.doesNotMatch(builtInOnly, /Workspace|Yours/);
  assert.match(readable(renderToStaticMarkup(createElement(TemplateGallery, { templates: undefined, busy: false, onPick: () => {} }))), /Loading templates/);
});

test('the menu keeps one "New document" button and adds the templates', () => {
  const html = renderToStaticMarkup(createElement(NewDocumentMenu, { driveId: 'drive-1', scope: 'org-1:user-a:s:0', disabled: false, onCreated: () => {} }));
  assert.equal((html.match(/>\s*(<svg[\s\S]*?<\/svg>)?\s*New document\s*</g) ?? []).length, 1);
  assert.match(html, /aria-label="New from a template"/);
  assert.match(html, /aria-expanded="false"/);
  // U9a review I2: both halves carry the shared control classes, so the coarse-pointer 44 px floor applies at every
  // width, and no min-h utility undercuts it.
  for (const name of ['New document', 'New from a template']) {
    const tag = html.match(new RegExp(`<button[^>]*aria-label="${name}"[^>]*>`))?.[0] ?? '';
    assert.match(tag, /class="[^"]*\bdeft-control\b[^"]*\bdeft-control-md\b/, `${name} uses deft-control deft-control-md`);
    assert.doesNotMatch(tag, /min-h-\[/, `${name} has no min-h utility`);
  }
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
