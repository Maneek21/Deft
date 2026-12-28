/**
 * What arrives after another tab has signed somebody else in is neither shown nor saved, also while this page has not
 * heard of it: its own memory still names the person before.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { before, beforeEach, test } from 'node:test';
import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';

const docSchema = createRequire(new URL('../../../../packages/doc-schema/package.json', import.meta.url));
const { Window } = docSchema('happy-dom') as { Window: new (options: object) => Window & typeof globalThis };
const win = new Window({ url: 'https://deft.test/' });
for (const [name, value] of Object.entries({ window: win, document: win.document, localStorage: win.localStorage, HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

// Loaded once the window is there: the client reads it as it starts.
let api: typeof import('@/lib/api').api;
let exportExcel: typeof import('@/lib/sheet-excel').exportExcel;
let downloadDocumentExport: typeof import('@/lib/document-export').downloadDocumentExport;
let downloadDriveFile: typeof import('@/lib/drive-files').downloadDriveFile;
let createWikiExportDownload: typeof import('@/lib/wiki-export-download').createWikiExportDownload;
let ProtectedDownload: typeof import('@/components/protected-file').ProtectedDownload;
let ExperienceSourceFiles: typeof import('@/components/apps/experience-source-files').ExperienceSourceFiles;
before(async () => {
  ({ api } = await import('@/lib/api'));
  ({ exportExcel } = await import('@/lib/sheet-excel'));
  ({ downloadDocumentExport } = await import('@/lib/document-export'));
  ({ downloadDriveFile } = await import('@/lib/drive-files'));
  ({ createWikiExportDownload } = await import('@/lib/wiki-export-download'));
  ({ ProtectedDownload } = await import('@/components/protected-file'));
  ({ ExperienceSourceFiles } = await import('@/components/apps/experience-source-files'));
});

const jwt = (who: string) => `h.${btoa(JSON.stringify({ id: who, org_id: 'org', sid: `${who}-1` }))}.s`;
const anotherTabSignsIn = (who: string) => { for (const key of ['deft-access-token', 'deft-refresh-token']) win.localStorage.setItem(key, jwt(who)); };
beforeEach(() => { api.setTokens(jwt('ana'), jwt('ana')); });

for (const switched of [false, true]) {
  test(`an exported sheet is ${switched ? 'not saved once somebody else is' : 'saved while the same person is'} signed in`, async (t) => {
    let saved = 0;
    t.mock.method(URL, 'createObjectURL', () => { saved += 1; return 'blob:none'; });
    t.mock.method(api, 'fetch', async () => { if (switched) anotherTabSignsIn('ben'); return new Response('sheet'); });
    assert.deepEqual(await exportExcel('sheet-1'), { ok: true, value: null });
    assert.equal(saved, switched ? 0 : 1);
  });

  const downloads: Record<string, () => Promise<unknown>> = {
    'an exported document': () => downloadDocumentExport('doc-1', 'Plan', 'docx'),
    'a file of a drive': () => downloadDriveFile('file-1', 'brief.pdf'),
    // The page still names the person before.
    'the export of Knowledge': () => createWikiExportDownload({ get: (path) => api.fetch(path), currentSession: () => 'ana', state: () => {} })(),
    'a file of a message': async () => {
      const place = win.document.body.appendChild(win.document.createElement('div'));
      const root = createRoot(place);
      await act(async () => { root.render(createElement(ProtectedDownload, { file: { id: 'file-1', name: 'brief.pdf' } } as ComponentProps<typeof ProtectedDownload>, 'brief.pdf')); });
      await act(async () => { place.querySelector('button')!.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
      assert.equal(place.querySelector('[role=alert]'), null);
      await act(async () => { root.unmount(); });
    },
  };
  for (const [what, download] of Object.entries(downloads)) test(`${what} is ${switched ? 'not saved once somebody else is' : 'saved while the same person is'} signed in`, async (t) => {
    let saved = 0;
    t.mock.method(URL, 'createObjectURL', () => { saved += 1; return 'blob:none'; });
    t.mock.method(api, 'fetch', async () => { if (switched) anotherTabSignsIn('ben'); return new Response('file', { headers: { 'Content-Type': 'text/markdown' } }); });
    await download();
    assert.equal(saved, switched ? 0 : 1);
  });

  test(`the files of a message are ${switched ? 'not shown once somebody else is' : 'shown while the same person is'} signed in`, async (t) => {
    const exposure = { exposure_id: 'scope', exposure_epoch: 2 };
    const files = [{ file_ref: 'f'.repeat(64), filename: 'brief.pdf', media_type: 'application/pdf', size_bytes: 3, disposition: 'attachment', preview: 'unsupported' }];
    let asked = 0;
    t.mock.method(api, 'fetch', async () => {
      asked += 1;
      if (switched) anotherTabSignsIn('ben');
      return Response.json({ ...exposure, expires_at: new Date(Date.now() + 60_000).toISOString(), files });
    });
    const place = win.document.body.appendChild(win.document.createElement('div'));
    const root = createRoot(place);
    await act(async () => { root.render(createElement(ExperienceSourceFiles, { sessionId: 's', resourceKey: 'inbox', recordId: 'r', exposure, ensureAuthority: async () => true })); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert.deepEqual([asked, place.textContent!.includes('brief.pdf')], [1, !switched]);
    await act(async () => { root.unmount(); });
  });
}

test('in a browser that refuses storage a file is saved while the person is signed in, and not once they signed out', async (t) => {
  const refused = { getItem() { throw new Error('refused'); }, setItem() { throw new Error('refused'); }, removeItem() { throw new Error('refused'); } };
  const kept = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', { value: refused, configurable: true, writable: true });
  t.after(() => { Object.defineProperty(globalThis, 'localStorage', { value: kept, configurable: true, writable: true }); });
  api.useStoredTokens(jwt('ana'), jwt('ana'));
  let saved = 0;
  t.mock.method(URL, 'createObjectURL', () => { saved += 1; return 'blob:none'; });
  let signsOut = false;
  t.mock.method(api, 'fetch', async () => { if (signsOut) api.clearTokens(); return new Response('file'); });
  await downloadDriveFile('file-1', 'brief.pdf');
  assert.equal(saved, 1);
  signsOut = true;
  await downloadDriveFile('file-1', 'brief.pdf');
  assert.equal(saved, 1);
});
