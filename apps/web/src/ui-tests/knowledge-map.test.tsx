/**
 * The knowledge map (170), the parts that run without a browser: what each kind of line looks like, the key, the words
 * for a line, the totals, the "no lines" note, and what the address says about the view and the map's scope.
 * knowledge-mounted.test.ts holds the drawing, the panel, the keyboard and the touch behaviour in a browser.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  GraphLineKey, GraphNoLines, KEY_FOUND, KEY_MADE, LINE_COLOUR, dashFor, graphCountWords, isMadeLink, lineWords, linesOf, reasonOf,
} from '@/app/(app)/knowledge/graph-lines';
import { graphKeyOf, scopeOfAddress, viewOfAddress, withGraphScope } from '@/app/(app)/knowledge/knowledge-address';

const words = (html: string) => [...`>${html}<`.matchAll(/>([^<]+)</g)].map((found) => found[1]).join(' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ').trim();
const address = (query: string) => new URLSearchParams(query);

test('a link a person or AI made is solid; a line the map found is dashed; all in one token', () => {
  assert.equal(isMadeLink('link'), true);
  assert.equal(isMadeLink(undefined), true, 'an older answer without kinds holds only stored links');
  assert.equal(dashFor('link'), null);
  for (const kind of ['mention', 'same_message', 'same_source', 'shared_tag'] as const) {
    assert.equal(isMadeLink(kind), false);
    assert.deepEqual(dashFor(kind), [6, 4]);
  }
  assert.equal(LINE_COLOUR, 'var(--input-border)');
  // No colour of its own in the drawing: it takes the tokens.
  const drawing = readFileSync(new URL('../app/(app)/knowledge/graph.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(drawing, /#[0-9a-fA-F]{6}\b|rgba?\(/);
});

test('the key says what a solid and a dashed line mean, in words and with a sample of each', () => {
  const html = renderToStaticMarkup(createElement(GraphLineKey));
  assert.match(words(html), new RegExp(`${KEY_MADE}.*${KEY_FOUND}`));
  assert.equal((html.match(/data-dashed/g) ?? []).length, 1, 'one dashed sample, one solid');
  assert.equal((html.match(/aria-hidden="true"/g) ?? []).length, 2, 'the samples are decoration: the words say it');
});

test('a line has its reason in words, and a page lists every one of its lines', () => {
  const titles: Record<string, string> = { a: 'Pricing', b: 'Launch plan' };
  const edge = { source: 'a', target: 'b', kind: 'same_message' as const, reason: 'Both come from the same message in #launch.' };
  assert.equal(lineWords(edge, (id) => titles[id]!), 'Pricing and Launch plan: Both come from the same message in #launch.');
  assert.equal(lineWords({ source: 'a', target: 'b' }, (id) => titles[id]!), 'Pricing and Launch plan: One page links to the other.');
  assert.equal(reasonOf({ source: 'a', target: 'b', reason: '' }), 'One page links to the other.');
  const many = Array.from({ length: 9 }, (_, i) => ({ source: 'hub', target: `p${i}` }));
  assert.deepEqual(linesOf([edge, { source: 'c', target: 'a' }, { source: 'c', target: 'd' }], 'a').map((l) => l.other), ['b', 'c']);
  assert.equal(linesOf(many, 'hub').length, 9, 'none left out, however many');
});

test('the totals say "showing N of M" only when pages were left out', () => {
  assert.equal(graphCountWords(3, 3, 2), '3 pages · 2 connections');
  assert.equal(graphCountWords(1, undefined, 1), '1 page · 1 connection');
  assert.equal(graphCountWords(200, 340, 0), 'showing 200 of 340 pages · 0 connections');
});

test('pages with no lines say so plainly; how to join them only where the editor offers mentions', () => {
  const withMentions = words(renderToStaticMarkup(createElement(GraphNoLines, { mentions: true })));
  assert.equal(withMentions, 'None of these pages are linked yet. To join two pages, @-mention one page in the other\'s text.');
  const without = words(renderToStaticMarkup(createElement(GraphNoLines, { mentions: false })));
  assert.equal(without, 'None of these pages are linked yet.');
  assert.doesNotMatch(withMentions + without, /Related pages/);
});

test('Knowledge opens on the map; ?view= picks a tab and ?type= the list', () => {
  assert.equal(viewOfAddress(address('')), 'graph');
  assert.equal(viewOfAddress(address('slug=page-1')), 'graph');
  assert.equal(viewOfAddress(address('view=graph&slug=page-1')), 'graph');
  assert.equal(viewOfAddress(address('type=decision')), 'pages', 'an older link to the filtered list');
  assert.equal(viewOfAddress(address('view=stats&type=decision')), 'stats');
  assert.equal(viewOfAddress(address('view=nonsense')), 'graph');
});

test('the map\'s scope is written with one name each, and the older names go', () => {
  const channel = withGraphScope(address('view=graph&space=old&graph=org&includeOrg=1&slug=page-1'), { mode: 'space', spaceId: 's2', includeOrg: false });
  assert.equal(channel.toString(), 'view=graph&slug=page-1&graphMode=space&space_id=s2&include_org=false');
  const company = withGraphScope(address('view=graph&space_id=s2&include_org=false&graph_space_id=s9&spaceId=s8'), { mode: 'org', spaceId: 's2', includeOrg: false });
  assert.equal(company.toString(), 'view=graph&graphMode=org', 'a company map names no channel');
});

test('the map\'s scope is read from the address before anything is fetched, older names too', () => {
  const read = (query: string) => scopeOfAddress(new URLSearchParams(query));
  assert.deepEqual(read(''), {});
  assert.deepEqual(read('graphMode=space&space_id=s2&include_org=false'), { mode: 'space', spaceId: 's2', includeOrg: false });
  assert.deepEqual(read('graphMode=org'), { mode: 'org' });
  assert.deepEqual(read('space=s3'), { mode: 'space', spaceId: 's3' }, 'a channel alone means its map');
  assert.deepEqual(read('graph=space&graph_space_id=s4&includeOrg=no'), { mode: 'space', spaceId: 's4', includeOrg: false });
  assert.deepEqual(read('graphMode=wide&include_org=true'), { includeOrg: true }, 'a mode it does not know is left out');
  assert.equal(graphKeyOf({ mode: 'org', spaceId: 's1', includeOrg: false }), 'org', 'the company map is one map');
  assert.notEqual(graphKeyOf({ mode: 'space', spaceId: 's1', includeOrg: true }), graphKeyOf({ mode: 'space', spaceId: 's1', includeOrg: false }));
});
