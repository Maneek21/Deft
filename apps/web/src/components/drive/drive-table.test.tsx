import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildDriveTree, type DocumentDto, type DriveSort } from '@/lib/drive-tree';
import { DriveTable } from './drive-table';

// The Drive page's table (plan U9a, design 3.1), rendered statically.
const doc = (id: string, title: string, position: number, over: Partial<DocumentDto> = {}): DocumentDto => ({
  id, title, icon: null, folder_id: null, parent_document_id: null, position, updated_at: '2026-11-26T00:00:00Z', ...over,
});

const nodes = buildDriveTree({
  folders: [{ id: 'f1', parent_folder_id: null, name: 'Specs', position: 0 }],
  documents: [
    doc('d-retry', 'Retry policy', 0, { folder_id: 'f1', last_edited_at: '2026-11-30T08:00:00.000Z', last_edited_by: 'u-ana' }),
    doc('d-launch', 'Launch spec', 0, { last_edited_at: '2026-11-29T08:00:00.000Z', last_edited_by: 'u-hidden-7f3a' }),
    doc('d-blank', '', 1),
    doc('d-sub', 'Sub-page', 0, { parent_document_id: 'd-launch' }),
  ],
});
const names: ReadonlyMap<string, string> = new Map([['u-ana', 'Ana Rao']]);

const render = (sort: DriveSort = 'drive', query = '') => renderToStaticMarkup(createElement(DriveTable, {
  title: 'Engineering', nodes, names, canEdit: true, sort, onSort: () => {}, query,
}));

const header = (markup: string, label: string) => {
  const match = new RegExp(`<div role="columnheader"([^>]*)>(?:(?!</div>).)*?${label}`).exec(markup);
  assert.ok(match, `a "${label}" column header`);
  return match[1]!;
};

test('the table is a treegrid named for the drive, with sortable Name and Last edited headers carrying aria-sort', () => {
  const markup = render();
  assert.match(markup, /role="treegrid"[^>]*aria-label="Engineering"|aria-label="Engineering"[^>]*role="treegrid"/);
  assert.match(header(markup, 'Name'), /aria-sort="none"/, 'the drive order is labelled Name with no arrow');
  assert.match(header(markup, 'Last edited'), /aria-sort="none"/);
  assert.doesNotMatch(header(markup, 'Edited by'), /aria-sort/, 'Edited by is not sortable');
  assert.match(markup, /<button[^>]*>(?:(?!<\/button>).)*Name/);
  assert.match(markup, /<button[^>]*>(?:(?!<\/button>).)*Last edited/);
  assert.doesNotMatch(markup, /<button[^>]*>(?:(?!<\/button>).)*Edited by/);
  assert.match(header(render('name-asc'), 'Name'), /aria-sort="ascending"/);
  assert.match(header(render('name-desc'), 'Name'), /aria-sort="descending"/);
  const edited = render('edited-desc');
  assert.match(header(edited, 'Last edited'), /aria-sort="descending"/);
  assert.match(header(edited, 'Name'), /aria-sort="none"/);
  assert.match(markup, /minmax\(0,1fr\)_150px_190px_40px/);
});

test('a hidden editor gives an empty Edited by cell and never their id; a known one is named', () => {
  const markup = render();
  assert.doesNotMatch(markup, /u-hidden-7f3a/);
  assert.doesNotMatch(markup, /u-ana/);
  assert.match(markup, /Ana Rao/);
  assert.ok((markup.match(/data-col="edited-by"/g) ?? []).length >= 3, 'an Edited by cell per row');
  assert.ok(markup.includes('<div role="gridcell" data-col="edited-by" class="hidden min-w-0 items-center gap-2 lg:flex"></div>'), 'an empty cell for the hidden editor');
});

test('an empty title reads "Untitled", folders count their items and parent pages their sub-pages', () => {
  const markup = render();
  assert.match(markup, />Untitled</);
  assert.match(markup, />1 item</);
  assert.match(markup, />1 sub-page</);
});

test('every document row has a row menu button named for it, folders none, and nothing is a native select', () => {
  const markup = render();
  const menus = markup.match(/aria-label="Actions for [^"]*"/g) ?? [];
  assert.deepEqual(menus.sort(), ['aria-label="Actions for Launch spec"', 'aria-label="Actions for Retry policy"', 'aria-label="Actions for Untitled"']);
  assert.match(markup, /aria-haspopup="menu"/);
  // Final review M4: no row menu is a tab stop (the treegrid pattern); the row's keys reach it.
  const buttons = markup.match(/<button[^>]*aria-label="Actions for [^"]*"[^>]*>/g) ?? [];
  assert.equal(buttons.length, 3);
  for (const button of buttons) assert.match(button, /tabindex="-1"/, button);
  assert.doesNotMatch(markup, /Actions for Specs/);
  assert.doesNotMatch(markup, /<select/);
  assert.match(markup, /aria-expanded="true"[^>]*aria-label="Collapse Specs"|aria-label="Collapse Specs"[^>]*aria-expanded="true"/, 'a top-level folder starts open');
  assert.match(markup, /aria-label="Expand Launch spec"/, 'a page with sub-pages starts closed');
  // U9a review I1: the focused row itself carries its expanded state (WAI treegrid), not only its disclosure button.
  assert.match(markup, /role="row"[^>]*aria-expanded="true"[^>]*>(?:(?!role="row")[\s\S])*Collapse Specs/, 'an open folder row is aria-expanded="true"');
  assert.match(markup, /role="row"[^>]*aria-expanded="false"[^>]*>(?:(?!role="row")[\s\S])*Expand Launch spec/, 'a closed parent row is aria-expanded="false"');
  const leafRow = markup.match(/<div role="row"[^>]*>(?:(?!role="row")[\s\S])*?href="\/d\/d-retry"/)?.[0] ?? '';
  assert.ok(leafRow.length > 0, 'the leaf row is found');
  assert.doesNotMatch(leafRow.slice(0, leafRow.indexOf('>') + 1), /aria-expanded/, 'a leaf row has no aria-expanded');
  assert.doesNotMatch(markup, />Sub-page</, 'so its sub-page is not drawn');
  assert.match(markup, /href="\/d\/d-launch"/, 'document rows link to the document');
});

test('a folder opens and closes by its name; one with nothing in it is plain text', () => {
  const withEmpty = buildDriveTree({
    folders: [{ id: 'f1', parent_folder_id: null, name: 'Specs', position: 0 }, { id: 'f2', parent_folder_id: null, name: 'Later', position: 1 }],
    documents: [doc('d-retry', 'Retry policy', 0, { folder_id: 'f1' })],
  });
  const markup = renderToStaticMarkup(createElement(DriveTable, { title: 'Engineering', nodes: withEmpty, names, canEdit: true, sort: 'drive', onSort: () => {}, query: '' }));
  assert.match(markup, /<button[^>]*title="Specs"[^>]*>Specs<\/button>/);
  assert.match(markup, /<span title="Later"[^>]*>Later<\/span>/);
});

test('a folder has a row menu for someone who can edit, and none for a viewer', () => {
  const table = (canEdit: boolean) => renderToStaticMarkup(createElement(DriveTable, {
    title: 'Engineering', nodes, names, canEdit, sort: 'drive', onSort: () => {}, query: '', onFolderRename: () => {}, onFolderMove: () => {}, onFolderDelete: () => {},
  }));
  assert.match(table(true), /aria-label="Actions for Specs"/);
  assert.doesNotMatch(table(false), /Actions for Specs/);
});

test('a search lists matching documents flat, each with its path', () => {
  const markup = render('drive', 'RETRY');
  assert.match(markup, /Retry policy/);
  assert.match(markup, />Specs</, 'the path line');
  assert.doesNotMatch(markup, /Launch spec/);
  assert.doesNotMatch(markup, /aria-label="(Expand|Collapse) /, 'no disclosure in a flat list');
});

// Files in drives: a file row links to its page, shows its size and has its own menu button.
test('a file row links to /f/<id>, shows its size and has an actions button, beside the documents', () => {
  const withFiles = buildDriveTree({
    folders: [],
    documents: [doc('d-one', 'Roadmap', 0)],
    files: [{
      id: 'file-1', drive_id: 'drv', folder_id: null, name: 'Budget.xlsx', size_bytes: 12_700, mime_type: 'application/octet-stream',
      kind: 'binary', version_count: 2, preview: 'none', download_only: false, created_by: 'u-ana', created_at: '2026-12-01T00:00:00.000Z',
      updated_by: 'u-ana', updated_at: '2026-12-02T00:00:00.000Z',
    }],
  });
  const markup = renderToStaticMarkup(createElement(DriveTable, {
    title: 'Engineering', nodes: withFiles, names, canEdit: true, sort: 'drive', onSort: () => {}, query: '',
  }));
  assert.match(markup, /href="\/f\/file-1"[^>]*data-row-kind="file"|data-row-kind="file"[^>]*href="\/f\/file-1"/);
  assert.match(markup, /12\.4 KB/);
  assert.match(markup, /aria-label="Actions for Budget\.xlsx"/);
  assert.match(markup, /Ana Rao/, 'the file’s last change names its uploader');
  assert.ok(markup.indexOf('Roadmap') < markup.indexOf('Budget.xlsx'), 'files follow the documents in the drive order');
});

test('Drive Home: a starred document shows a star named "Favourite" by its title; no star without isStarred', () => {
  const starred = renderToStaticMarkup(createElement(DriveTable, {
    title: 'Engineering', nodes, names, canEdit: true, sort: 'drive', onSort: () => {}, query: '',
    isStarred: (kind: 'document' | 'file', id: string) => kind === 'document' && id === 'd-launch', onToggleStar: () => {},
  }));
  assert.equal(starred.match(/data-starred=""/g)?.length, 1, 'only the starred row');
  assert.match(starred, /Launch spec(?:(?!data-row=).)*data-starred=""(?:(?!data-row=).)*Favourite/s);
  assert.doesNotMatch(render(), /data-starred/);
});
