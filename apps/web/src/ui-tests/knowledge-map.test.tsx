/**
 * The knowledge map (170): Knowledge opens on it, its lines say how they were made by their style and not by colour
 * alone, a key says what each style means, every line has a reason a finger can reach, the totals say when pages are
 * left out, and pages with no lines say how to join them. knowledge-mounted.test.ts holds the same in a browser.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  GraphLineKey, GraphNoLines, KEY_FOUND, KEY_MADE, LINE_COLOUR, dashFor, graphCountWords, isMadeLink, lineWords, linesOf,
} from '@/app/(app)/knowledge/graph-lines';

const source = (relative: string) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const KNOWLEDGE = source('app/(app)/knowledge/page.tsx');
const GRAPH = source('app/(app)/knowledge/graph.tsx');
const words = (html: string) => [...`>${html}<`.matchAll(/>([^<]+)</g)].map((found) => found[1]).join(' ').replace(/\s+/g, ' ').trim();

test('a link a person or AI made is solid; a line the map found is dashed; all in one token', () => {
  assert.equal(isMadeLink('link'), true);
  assert.equal(isMadeLink(undefined), true, 'an older answer without kinds holds only stored links');
  assert.equal(dashFor('link'), null);
  for (const kind of ['mention', 'same_message', 'same_source', 'shared_tag'] as const) {
    assert.equal(isMadeLink(kind), false);
    assert.deepEqual(dashFor(kind), [6, 4]);
  }
  assert.equal(LINE_COLOUR, 'var(--input-border)', 'the token knowledge-mounted.test.ts measures at 3:1');
  // The drawing sets the dash from the kind and keeps one colour for both styles.
  assert.match(GRAPH, /dashFor\(/);
  assert.match(GRAPH, /LINE_COLOUR/);
  assert.doesNotMatch(GRAPH, /#[0-9a-fA-F]{6}\b|rgba?\(/);
});

test('the key says what a solid and a dashed line mean, and the map shows it', () => {
  const html = renderToStaticMarkup(createElement(GraphLineKey));
  assert.match(words(html), new RegExp(`${KEY_MADE}.*${KEY_FOUND}`));
  assert.equal((html.match(/data-dashed/g) ?? []).length, 1, 'one dashed sample, one solid');
  assert.equal((html.match(/aria-hidden="true"/g) ?? []).length, 2, 'the samples are decoration: the words say it');
  assert.match(GRAPH, /<GraphLineKey\s*\/>/);
});

test('a line has its reason in words, for a pointer, a finger and a keyboard', () => {
  const titles: Record<string, string> = { a: 'Pricing', b: 'Launch plan' };
  const edge = { source: 'a', target: 'b', kind: 'same_message' as const, reason: 'Both come from the same message in #launch.' };
  assert.equal(lineWords(edge, (id) => titles[id]!), 'Pricing and Launch plan: Both come from the same message in #launch.');
  assert.equal(lineWords({ source: 'a', target: 'b' }, (id) => titles[id]!), 'Pricing and Launch plan: One page lists the other as a related page.');
  assert.deepEqual(linesOf([edge, { source: 'c', target: 'a' }, { source: 'c', target: 'd' }], 'a').map((l) => l.other), ['b', 'c']);
  // Hover, a press (touch has no hover) and the keyboard focus of a page all show the readout.
  assert.match(GRAPH, /data-graph-reason/);
  assert.match(GRAPH, /\.on\('mouseenter'[\s\S]*?showLine/);
  assert.match(GRAPH, /\.on\('click'[\s\S]*?showLine/);
  assert.match(GRAPH, /aria-live="polite"/);
});

test('a page that is pressed, focused or open highlights its lines and its neighbours', () => {
  assert.match(GRAPH, /function highlight\(/);
  assert.match(GRAPH, /selectedSlug/);
  assert.match(GRAPH, /data-neighbour/);
});

test('the totals say "showing N of M" only when pages were left out', () => {
  assert.equal(graphCountWords(3, 3, 2), '3 pages · 2 connections');
  assert.equal(graphCountWords(1, undefined, 1), '1 page · 1 connection');
  assert.equal(graphCountWords(200, 340, 0), 'showing 200 of 340 pages · 0 connections');
  assert.match(KNOWLEDGE, /graphCountWords\(/);
});

test('pages with no lines say so and how to join them; a failed load is never an empty map', () => {
  const note = words(renderToStaticMarkup(createElement(GraphNoLines)));
  assert.match(note, /No lines between these pages yet\./);
  assert.match(note, /Related pages/);
  assert.match(note, /@-mention a page/);
  assert.match(KNOWLEDGE, /edges\.length === 0 && <GraphNoLines \/>/);
  // The error is decided before the empty state.
  assert.ok(KNOWLEDGE.indexOf('The graph could not be loaded.') < KNOWLEDGE.indexOf('No graph data'));
});

test('Knowledge opens on the map, a tab writes ?view=, and the map opens a page beside it', () => {
  assert.match(KNOWLEDGE, /return 'graph';/, 'no ?view= means the map');
  assert.match(KNOWLEDGE, /next\.set\('view', view\)/);
  assert.match(KNOWLEDGE, /<AppBottomSheet\b/, 'a phone opens the page in a sheet');
  assert.match(KNOWLEDGE, /data-map-panel/, 'a laptop opens it in a side panel');
  assert.match(KNOWLEDGE, /Back to map/);
});

test('the create and edit forms send related_slugs, and a space page names its space', () => {
  assert.match(KNOWLEDGE, /<RelatedPagesPicker\b[\s\S]*?<RelatedPagesPicker\b/, 'in both forms');
  assert.match(KNOWLEDGE, /related_slugs: related\.map/);
  assert.match(KNOWLEDGE, /related_slugs: editRelated\.map/);
  assert.match(KNOWLEDGE, /space_id: scope === 'space' \? spaceId : undefined/);
  assert.match(KNOWLEDGE, /aria-label="Space for the page"/);
});
