/**
 * Regression tests for Knowledge & Docs UI bugfixes:
 * - M-6: safeResourceUrl and EntryCard handling of non-string / non-http(s) metadata.url
 * - L-2.4: TitleField does not remount via key={title} on remote title updates
 * - L-2.5: encodeURIComponent applied to all wiki slug URL interpolations
 * - L-2.7: dead legacy canvas-panel.tsx removed and no references remain
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ContextType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EntryCard, safeResourceUrl } from '@/components/knowledge-panel';
import { TitleField } from '@/components/documents/document-page';
import { AuthContext } from '@/lib/auth-context';

const src = fileURLToPath(new URL('..', import.meta.url));
const read = (file: string) => readFileSync(path.join(src, file), 'utf8');
const noop = () => {};

function renderEntryCard(entryOverrides: Record<string, unknown>, opts: { isExpanded?: boolean; isEditing?: boolean; role?: string } = {}) {
  const entry = {
    id: 'entry-1',
    type: 'resource' as const,
    title: 'Resource Entry',
    content: 'Resource details',
    metadata: {},
    source_message_id: null,
    source_space_id: null,
    created_by: 'u1',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    author_name: 'Alice',
    author_avatar: null,
    slug: 'resource-entry',
    scope: 'space',
    space_id: 'space-1',
    ...entryOverrides,
  };
  return renderToStaticMarkup(
    <AuthContext.Provider value={{ user: { id: 'u1', role: opts.role ?? 'owner' } } as unknown as ContextType<typeof AuthContext>}>
      <EntryCard
        entry={entry}
        isExpanded={opts.isExpanded ?? true}
        isEditing={opts.isEditing ?? false}
        onToggle={noop}
        onEdit={noop}
        onCancelEdit={noop}
        onSaved={noop}
        onDelete={noop}
        deleteFailed={null}
        spaceId="space-1"
      />
    </AuthContext.Provider>,
  );
}

// ── M-6 ────────────────────────────────────────────────────────────

test('M-6: safeResourceUrl accepts http/https URLs and rejects non-strings and unsafe schemes', () => {
  assert.equal(safeResourceUrl('https://example.com/guide'), 'https://example.com/guide');
  assert.equal(safeResourceUrl('  http://example.com/docs  '), 'http://example.com/docs');
  assert.equal(safeResourceUrl(123), null);
  assert.equal(safeResourceUrl(true), null);
  assert.equal(safeResourceUrl({ url: 'https://example.com' }), null);
  assert.equal(safeResourceUrl('javascript:alert(1)'), null);
  assert.equal(safeResourceUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(safeResourceUrl('ftp://example.com/file'), null);
  assert.equal(safeResourceUrl(''), null);
});

test('M-6: EntryCard expands and edits legacy entries with numeric or javascript: metadata.url without throwing', () => {
  const numericHtml = renderEntryCard({ metadata: { url: 123 } });
  assert.match(numericHtml, /Resource details/);
  assert.doesNotMatch(numericHtml, /href="123"/);

  const jsHtml = renderEntryCard({ metadata: { url: 'javascript:alert(1)' } });
  assert.match(jsHtml, /Resource details/);
  assert.doesNotMatch(jsHtml, /javascript:/i);

  const editNumericHtml = renderEntryCard({ metadata: { url: 123, status: 42 } }, { isEditing: true });
  assert.match(editNumericHtml, /aria-label="URL"/);

  const validHtml = renderEntryCard({ metadata: { url: 'https://example.com/guide' } });
  assert.match(validHtml, /href="https:\/\/example\.com\/guide"/);
});

// ── L-2.5 ──────────────────────────────────────────────────────────

test('L-2.5: KnowledgePanel and Knowledge page encode slugs with encodeURIComponent', () => {
  const html = renderEntryCard({ slug: 'val-wd#frag?a=1&b=2' });
  assert.match(html, /href="\/knowledge\?slug=val-wd%23frag%3Fa%3D1%26b%3D2"/);

  const pageSource = read('app/(app)/knowledge/page.tsx');
  assert.match(pageSource, /api\.patch\(`\/api\/wiki\/\$\{encodeURIComponent\(detail\.slug\)\}`/);
  assert.match(pageSource, /api\.fetch\(`\/api\/wiki\/\$\{encodeURIComponent\(slug\)\}\/history`/);
  assert.doesNotMatch(pageSource, /\/api\/wiki\/\$\{(?!encodeURIComponent\()(?:detail\.slug|slug|deletedSlug)\}/);
});

// ── L-2.4 ──────────────────────────────────────────────────────────

test('L-2.4: TitleField renders cleanly without key={title} remounting', () => {
  const editableHtml = renderToStaticMarkup(
    <TitleField title="Initial title" editable={true} onSave={noop} />,
  );
  assert.match(editableHtml, /<textarea[^>]*aria-label="Document title"/);
  assert.match(editableHtml, />Initial title<\/textarea>/);

  const readOnlyHtml = renderToStaticMarkup(
    <TitleField title="Read only title" editable={false} onSave={noop} />,
  );
  assert.match(readOnlyHtml, /<h1[^>]*>Read only title<\/h1>/);

  const docPageSource = read('components/documents/document-page.tsx');
  assert.doesNotMatch(docPageSource, /key=\{title\}/, 'TitleField textarea must not remount via key={title}');
  assert.match(docPageSource, /<TitleField key=\{document\.id\}/, 'TitleField should key on document.id');
});

// ── L-2.7 ──────────────────────────────────────────────────────────

test('L-2.7: legacy canvas-panel.tsx is deleted and unreferenced across apps/web/src', () => {
  assert.equal(existsSync(path.join(src, 'components/canvas-panel.tsx')), false);
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'ui-tests' ? [] : walk(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : [];
  });
  for (const file of walk(src)) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /canvas-panel|CanvasPanel/, `${path.relative(src, file)} references deleted CanvasPanel`);
  }
});
