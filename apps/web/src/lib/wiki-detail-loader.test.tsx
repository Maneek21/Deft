import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

const knowledgePageSource = () =>
  readFileSync(new URL('../app/(app)/knowledge/page.tsx', import.meta.url), 'utf8');

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

test('wikiDetailFailureStatus maps 404/403 to not_found and 5xx/other failures to error', async () => {
  const { wikiDetailFailureStatus } = await import('./wiki-detail-loader');
  assert.equal(wikiDetailFailureStatus(404), 'not_found');
  assert.equal(wikiDetailFailureStatus(403), 'not_found');
  assert.equal(wikiDetailFailureStatus(500), 'error');
  assert.equal(wikiDetailFailureStatus(502), 'error');
  assert.equal(wikiDetailFailureStatus(503), 'error');
  assert.equal(wikiDetailFailureStatus(429), 'error');
});

test('loadWikiDetail resolves 404 to not_found instead of spinning forever', async () => {
  const { loadWikiDetail } = await import('./wiki-detail-loader');
  const seen: Array<{ slug: string; status: string; detail: unknown }> = [];
  const req = loadWikiDetail<{ title: string }>({
    slug: 'deleted-page',
    request: async () => ({ ok: false, status: 404, json: async () => ({ error: 'Page not found' }) }),
    publish: (snapshot) => { seen.push(snapshot); },
  });
  await req.finished;
  assert.deepEqual(seen, [
    { slug: 'deleted-page', status: 'loading', detail: null },
    { slug: 'deleted-page', status: 'not_found', detail: null },
  ]);
});

test('loadWikiDetail resolves 5xx and network failures to retryable error state', async () => {
  const { loadWikiDetail } = await import('./wiki-detail-loader');
  const seen500: Array<{ slug: string; status: string; detail: unknown }> = [];
  const serverErr = loadWikiDetail<{ title: string }>({
    slug: 'server-oops',
    request: async () => ({ ok: false, status: 500, json: async () => ({ error: 'Internal error' }) }),
    publish: (snapshot) => { seen500.push(snapshot); },
  });
  await serverErr.finished;
  assert.deepEqual(seen500.at(-1), { slug: 'server-oops', status: 'error', detail: null });

  const seenNet: Array<{ slug: string; status: string; detail: unknown }> = [];
  const netErr = loadWikiDetail<{ title: string }>({
    slug: 'offline-page',
    request: async () => { throw new TypeError('Failed to fetch'); },
    publish: (snapshot) => { seenNet.push(snapshot); },
  });
  await netErr.finished;
  assert.deepEqual(seenNet.at(-1), { slug: 'offline-page', status: 'error', detail: null });
});

test('loadWikiDetail suppresses late responses from a previous slug after dispose', async () => {
  const { loadWikiDetail } = await import('./wiki-detail-loader');
  const oldPending = deferred<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
  const seen: Array<{ slug: string; status: string; detail: unknown }> = [];

  const first = loadWikiDetail<{ title: string }>({
    slug: 'old-slug',
    request: () => oldPending.promise,
    publish: (snapshot) => { seen.push(snapshot); },
  });
  first.dispose();

  const second = loadWikiDetail<{ title: string }>({
    slug: 'missing-slug',
    request: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    publish: (snapshot) => { seen.push(snapshot); },
  });
  await second.finished;

  oldPending.resolve({ ok: true, status: 200, json: async () => ({ title: 'Stale Secret' }) });
  await first.finished;

  assert.deepEqual(seen.at(-1), { slug: 'missing-slug', status: 'not_found', detail: null });
  assert.ok(!seen.some((s) => (s.detail as { title?: string } | null)?.title === 'Stale Secret'));
});

test('WikiDetailStateCard renders plain not-found state without Edit, Delete, or Try again', async () => {
  const { WikiDetailStateCard } = await import('../components/wiki-detail-state-card');
  const html = renderToStaticMarkup(
    <WikiDetailStateCard status="not_found" onBack={() => undefined} />,
  );
  assert.match(html, /This page isn(&#x27;|')t available\. It may have been deleted, or you may not have access\./);
  assert.match(html, /Back to Knowledge/);
  assert.doesNotMatch(html, /Try again/);
  assert.doesNotMatch(html, />\s*Edit\s*</);
  assert.doesNotMatch(html, />\s*Delete\s*</);
});

test('WikiDetailStateCard renders retryable error state without not-found copy, Edit, or Delete', async () => {
  const { WikiDetailStateCard } = await import('../components/wiki-detail-state-card');
  const html = renderToStaticMarkup(
    <WikiDetailStateCard status="error" onBack={() => undefined} onRetry={() => undefined} />,
  );
  assert.match(html, /Try again/);
  assert.match(html, /Back to Knowledge/);
  assert.doesNotMatch(html, /This page isn(&#x27;|')t available/);
  assert.doesNotMatch(html, />\s*Edit\s*</);
  assert.doesNotMatch(html, />\s*Delete\s*</);
});

test('KnowledgePage wires loadWikiDetail, WikiDetailStateCard, and clears detail on 404/error', () => {
  const src = knowledgePageSource();
  assert.match(src, /loadWikiDetail/);
  assert.match(src, /WikiDetailStateCard/);
  assert.match(src, /detailStatus === 'not_found'/);
  assert.match(src, /detailStatus === 'error'/);
  assert.match(src, /encodeURIComponent\(slug\)/);
  assert.doesNotMatch(src, /detailLoading \|\| !detail/);
});
