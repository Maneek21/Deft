/**
 * The knowledge map's lines, worked out without AI from what the viewer can open (170). The rules alone, without a
 * database: wiki-graph-edges-db.test.ts holds the route and its privacy.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildWikiGraphEdges, SHARED_TAG_MAX, SHARED_TAG_MIN, type WikiGraphNodeFacts } from '../src/lib/wiki-graph-edges.js';

const node = (id: string, facts: Partial<WikiGraphNodeFacts> = {}): WikiGraphNodeFacts => ({
  id, tags: [], mentions: [], origin: null, sources: [], ...facts,
});
const pair = (edge: { source: string; target: string }) => [edge.source, edge.target].sort().join('+');

test('each kind of line, with a plain reason and the old context field', () => {
  const edges = buildWikiGraphEdges({
    nodes: [
      node('a'), node('b'),
      node('c', { mentions: ['d'] }), node('d'),
      node('e', { origin: { message: 'm1', root: 'm1', place: 'launch' } }), node('f', { origin: { message: 'm1', root: 'm1', place: 'launch' } }),
      node('g', { sources: [{ key: 'message:m9', place: 'sales' }] }), node('h', { sources: [{ key: 'message:m9', place: 'sales' }] }),
      node('i', { tags: ['pricing'] }), node('j', { tags: ['pricing'] }),
    ],
    links: [{ source: 'a', target: 'b' }],
  });
  const byPair = new Map(edges.map((e) => [pair(e), e]));
  assert.equal(byPair.get('a+b')?.kind, 'link');
  assert.equal(byPair.get('a+b')?.source, 'a', 'a stored link keeps its direction');
  assert.equal(byPair.get('c+d')?.kind, 'mention');
  assert.equal(byPair.get('e+f')?.kind, 'same_message');
  assert.equal(byPair.get('e+f')?.reason, 'Both come from the same message in #launch.');
  assert.equal(byPair.get('g+h')?.kind, 'same_source');
  assert.equal(byPair.get('g+h')?.reason, 'Both cite the same message in #sales.');
  assert.equal(byPair.get('i+j')?.kind, 'shared_tag');
  assert.equal(byPair.get('i+j')?.reason, 'Both are tagged “pricing”.');
  assert.equal(edges.length, 5);
  for (const edge of edges) {
    assert.equal(edge.context, null, 'the old field stays, empty');
    assert.match(edge.reason, /^[A-Z].*\.$/, 'a short plain sentence');
  }
});

test('one line per pair, and the strongest kind wins', () => {
  const shared = { origin: { message: 'm1', root: 'm1', place: 'launch' }, sources: [{ key: 'message:m2', place: 'launch' }], tags: ['beta'] };
  const edges = buildWikiGraphEdges({
    nodes: [
      node('a', { ...shared, mentions: ['b'] }), node('b', shared),
      node('c', { ...shared, mentions: ['d'] }), node('d', { ...shared, mentions: ['c'] }),
      node('e', shared), node('f', shared),
    ],
    links: [{ source: 'b', target: 'a' }, { source: 'a', target: 'b' }],
  });
  const kinds = new Map(edges.map((e) => [pair(e), e.kind]));
  assert.equal(kinds.get('a+b'), 'link');
  assert.equal(kinds.get('c+d'), 'mention');
  assert.equal(kinds.get('a+c'), 'same_message');
  assert.equal(new Set(edges.map(pair)).size, edges.length, 'never two lines for one pair');
});

test('a thread joins its pages; a source outranks a tag', () => {
  const edges = buildWikiGraphEdges({
    nodes: [
      node('a', { origin: { message: 'root', root: 'root', place: null } }),
      node('b', { origin: { message: 'reply', root: 'root', place: null }, tags: ['x'] }),
      node('c', { sources: [{ key: 'message:s', place: null }], tags: ['x'] }),
      node('d', { sources: [{ key: 'message:s', place: null }], tags: ['x'] }),
    ],
    links: [],
  });
  const byPair = new Map(edges.map((e) => [pair(e), e]));
  assert.equal(byPair.get('a+b')?.reason, 'Both come from the same chat thread.');
  assert.equal(byPair.get('c+d')?.kind, 'same_source');
  assert.equal(byPair.get('c+d')?.reason, 'Both cite the same chat message.');
  assert.equal(byPair.get('b+c')?.kind, 'shared_tag');
});

test(`a tag joins pages only while ${SHARED_TAG_MIN} to ${SHARED_TAG_MAX} of them carry it`, () => {
  assert.deepEqual([SHARED_TAG_MIN, SHARED_TAG_MAX], [2, 5]);
  const many = Array.from({ length: SHARED_TAG_MAX + 1 }, (_, i) => node(`common${i}`, { tags: ['common'] }));
  const few = Array.from({ length: SHARED_TAG_MAX }, (_, i) => node(`few${i}`, { tags: ['Few'] }));
  const edges = buildWikiGraphEdges({ nodes: [...many, ...few, node('alone', { tags: ['alone'] })], links: [] });
  assert.equal(edges.filter((e) => e.source.startsWith('common')).length, 0, 'a common tag draws no hairball');
  assert.equal(edges.filter((e) => e.source.startsWith('few')).length, (SHARED_TAG_MAX * (SHARED_TAG_MAX - 1)) / 2);
  // The mark a reversed decision carries is not a topic.
  const reversed = buildWikiGraphEdges({ nodes: [node('r1', { tags: ['reversed'] }), node('r2', { tags: ['reversed'] })], links: [] });
  assert.deepEqual(reversed, []);
});

test('lines never point outside the pages drawn, nor at the page itself', () => {
  const edges = buildWikiGraphEdges({
    nodes: [node('a', { mentions: ['hidden', 'a'] }), node('b')],
    links: [{ source: 'a', target: 'hidden' }, { source: 'hidden', target: 'b' }, { source: 'a', target: 'a' }],
  });
  assert.deepEqual(edges, []);
});

test('a big group of pages from one message is drawn as a star, not every pair', () => {
  const nodes = Array.from({ length: 20 }, (_, i) => node(`p${i}`, { origin: { message: 'm', root: 'm', place: 'all' } }));
  const edges = buildWikiGraphEdges({ nodes, links: [] });
  assert.equal(edges.length, 19);
  assert.ok(edges.every((e) => e.source === 'p0' || e.target === 'p0'));
});

test('a pair a big group leaves out of its star still gets its strongest shared fact', () => {
  // Seven pages from one message: a star joins p0 to the rest. p1 and p2 also share a rare tag, so the tag chooses
  // that pair, but what the two share most strongly is the message, and the line says so.
  const nodes = Array.from({ length: 7 }, (_, i) => node(`p${i}`, {
    origin: { message: 'm', root: 'm', place: 'launch' },
    tags: i === 1 || i === 2 ? ['rare'] : [],
  }));
  const edges = buildWikiGraphEdges({ nodes, links: [] });
  const byPair = new Map(edges.map((e) => [pair(e), e]));
  assert.equal(edges.length, 7, 'six star lines and the pair the tag chose');
  assert.equal(byPair.get('p1+p2')?.kind, 'same_message');
  assert.equal(byPair.get('p1+p2')?.reason, 'Both come from the same message in #launch.');
  assert.ok(edges.every((e) => e.kind === 'same_message'));
});
