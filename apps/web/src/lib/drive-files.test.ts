import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chooseDrivePreview, driveFileCategory, driveFileContentPath, driveFileKey, driveFilePageKey, formatBytes, parseCsvPreview, PREVIEW_IMAGE_TYPES, uploadProblem, type DriveFileDto,
} from './drive-files';

// Files in drives on the web: the preview chooser and the helpers the listing and the file page use.
const file = (over: Partial<DriveFileDto>): DriveFileDto => ({
  id: 'f1', drive_id: 'd1', folder_id: null, name: 'file.bin', size_bytes: 10, mime_type: 'application/octet-stream', kind: 'binary',
  version_count: 1, preview: 'none', download_only: false, created_by: null, created_at: '2026-12-07T00:00:00.000Z',
  updated_by: null, updated_at: '2026-12-07T00:00:00.000Z', ...over,
});

test('the file page asks for its file only while files are switched on', () => {
  assert.equal(driveFilePageKey('f/1', true), driveFileKey('f/1'));
  assert.equal(driveFilePageKey('f/1', false), null);
});

test('chooseDrivePreview shows raster images from a Blob of their own allowlisted type', () => {
  for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
    assert.deepEqual(chooseDrivePreview(file({ name: 'a', mime_type: type, preview: 'image' })), { kind: 'image', blobType: type });
  }
});

test('chooseDrivePreview never shows SVG, HTML or a type outside the allowlist, whatever the API says', () => {
  for (const type of ['image/svg+xml', 'text/html', 'application/xhtml+xml', 'image/bmp', '', 'application/octet-stream']) {
    const choice = chooseDrivePreview(file({ name: 'x', mime_type: type, preview: 'image' }));
    assert.equal(choice.kind, 'download', type);
  }
  assert.equal(PREVIEW_IMAGE_TYPES.has('image/svg+xml'), false);
});

test('chooseDrivePreview: PDF is download-only at launch, with its own reason', () => {
  assert.deepEqual(chooseDrivePreview(file({ name: 'r.pdf', mime_type: 'application/pdf', preview: 'none' })), { kind: 'download', reason: 'pdf' });
  // Even if an API ever said image for it.
  assert.equal(chooseDrivePreview(file({ name: 'r.pdf', mime_type: 'application/pdf', preview: 'image' })).kind, 'download');
});

test('chooseDrivePreview: a download-only file (stored HTML or SVG, or a mismatched type) is never previewed', () => {
  assert.deepEqual(chooseDrivePreview(file({ mime_type: 'image/png', preview: 'image', download_only: true })), { kind: 'download', reason: 'download_only' });
  assert.deepEqual(chooseDrivePreview(file({ mime_type: 'text/plain', preview: 'text', download_only: true })), { kind: 'download', reason: 'download_only' });
});

test('chooseDrivePreview: text and CSV go through the text preview; TSV by type or name', () => {
  assert.deepEqual(chooseDrivePreview(file({ name: 'n.txt', mime_type: 'text/plain', preview: 'text' })), { kind: 'text' });
  assert.deepEqual(chooseDrivePreview(file({ name: 'd.csv', mime_type: 'text/csv', preview: 'csv' })), { kind: 'csv', delimiter: ',' });
  assert.deepEqual(chooseDrivePreview(file({ name: 'd.tsv', mime_type: 'text/plain', preview: 'csv' })), { kind: 'csv', delimiter: '\t' });
  assert.deepEqual(chooseDrivePreview(file({ name: 'd', mime_type: 'text/tab-separated-values', preview: 'csv' })), { kind: 'csv', delimiter: '\t' });
});

test('chooseDrivePreview: anything else is a download', () => {
  assert.deepEqual(chooseDrivePreview(file({ name: 'a.zip', mime_type: 'application/zip' })), { kind: 'download', reason: 'no_preview' });
});

test('formatBytes', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(980), '980 B');
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(12_700), '12.4 KB');
  assert.equal(formatBytes(50 * 1024 * 1024), '50 MB');
  assert.equal(formatBytes(-1), '');
});

test('driveFileCategory by detected type, then extension', () => {
  assert.equal(driveFileCategory({ name: 'x', mime_type: 'application/pdf' }), 'pdf');
  assert.equal(driveFileCategory({ name: 'x.png', mime_type: 'image/png' }), 'image');
  assert.equal(driveFileCategory({ name: 'logo.svg', mime_type: 'application/octet-stream' }), 'other');
  assert.equal(driveFileCategory({ name: 'Q4.xlsx', mime_type: 'application/octet-stream' }), 'spreadsheet');
  assert.equal(driveFileCategory({ name: 'deck.PPTX', mime_type: 'application/octet-stream' }), 'presentation');
  assert.equal(driveFileCategory({ name: 'notes', mime_type: 'text/plain' }), 'text');
});

test('parseCsvPreview handles quotes, doubled quotes, CRLF and caps rows and columns', () => {
  const parsed = parseCsvPreview('a,b,c\r\n"x, y","say ""hi""",3\n');
  assert.deepEqual(parsed.rows, [['a', 'b', 'c'], ['x, y', 'say "hi"', '3']]);
  assert.equal(parsed.truncatedRows, false);
  const many = parseCsvPreview(Array.from({ length: 10 }, (_, i) => `${i},${i}`).join('\n'), ',', 3, 1);
  assert.equal(many.rows.length, 3);
  assert.equal(many.truncatedRows, true);
  assert.equal(many.truncatedColumns, true);
  assert.deepEqual(many.rows[0], ['0']);
  assert.deepEqual(parseCsvPreview('a\tb', '\t').rows, [['a', 'b']]);
});

test('uploadProblem refuses a file over the limit before sending it', () => {
  assert.equal(uploadProblem({ name: 'ok.txt', size: 10 }, 100), null);
  assert.match(uploadProblem({ name: 'big.zip', size: 101 }, 100) ?? '', /big\.zip is larger than/);
  assert.equal(uploadProblem({ name: 'edge', size: 100 }, 100), null);
});

test('the content address: a version and a preview purpose are query parameters, a download carries neither', () => {
  assert.equal(driveFileContentPath('f 1'), '/api/drive-files/f%201/content');
  assert.equal(driveFileContentPath('f1', 'v1'), '/api/drive-files/f1/content?version=v1');
  assert.equal(driveFileContentPath('f1', null, 'preview'), '/api/drive-files/f1/content?purpose=preview');
  assert.equal(driveFileContentPath('f1', 'v/2', 'preview'), '/api/drive-files/f1/content?version=v%2F2&purpose=preview');
});
