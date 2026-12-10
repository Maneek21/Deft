import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseExportFilename } from './document-export';

const HERE = dirname(fileURLToPath(import.meta.url));

test('parseExportFilename prefers RFC 5987 filename*, falls back to quoted filename, and sanitizes title', () => {
  assert.equal(
    parseExportFilename(`attachment; filename="fallback.docx"; filename*=UTF-8''Caf%C3%A9%20Plan.docx`, 'Ignored', 'docx'),
    'Café Plan.docx',
  );
  assert.equal(
    parseExportFilename(`attachment; filename="Q4 Spec.md"`, 'Ignored', 'markdown'),
    'Q4 Spec.md',
  );
  // Path separators in header are stripped
  assert.equal(
    parseExportFilename(`attachment; filename*=UTF-8''..%2Fevil%5Cfile.md`, 'Safe', 'markdown'),
    '..evilfile.md',
  );
  // Fallback when header is missing or malformed
  assert.equal(parseExportFilename(null, 'Roadmap: Q4 / 2026', 'docx'), 'Roadmap Q4 2026.docx');
  assert.equal(parseExportFilename(null, '', 'markdown'), 'Untitled.md');
});

test('globals.css defines a print stylesheet that switches to light palette, un-clips shells, and hides UI chrome', async () => {
  const css = await readFile(join(HERE, '../app/globals.css'), 'utf8');
  assert.match(css, /@media\s+print\s*\{/, 'contains @media print block');
  assert.match(css, /@page\s*\{/, 'defines @page margins');
  assert.match(css, /--surface\s*:\s*#ffffff/i, 'overrides dark-mode surface token to white for print');
  assert.match(css, /\[data-print-shell\]/, 'un-clips app layout shell for multi-page printing');
  assert.match(css, /\[data-print-hide\]/, 'hides non-document chrome in print');
  assert.match(css, /\[data-document-caret\]/, 'hides live collaboration carets in print');
  assert.match(css, /\.deft-agent-edit/, 'neutralizes agent-edit highlight fills in print');
});
