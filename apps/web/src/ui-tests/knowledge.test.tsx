/**
 * Knowledge, the Knowledge side panel, Skills and the task template picker (170): a kind of page has a fixed colour with
 * its word and icon, a trust mark has words, the list has one row of views and one row of filters, New is there on a
 * phone, and a list that could not load says so instead of looking empty.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConfidenceMark, DecisionState, MemoryRouteBadge, WIKI_TYPE_VISUALS, WikiTypeTag, WikiTypeTile } from '@/components/wiki-marks';
import { WIKI_SCOPE_FILTERS, WIKI_TYPE_FILTERS, WikiFilters } from '@/components/wiki-filters';

const source = (relative: string) => readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const KNOWLEDGE = 'app/(app)/knowledge/page.tsx';
const GRAPH = 'app/(app)/knowledge/graph.tsx';
const SKILLS = 'app/(app)/skills/page.tsx';
const SKILL = 'app/(app)/skills/[slug]/page.tsx';
const PANEL = 'components/knowledge-panel.tsx';
const PICKER = 'components/template-picker-modal.tsx';
const FILES = [KNOWLEDGE, GRAPH, SKILLS, SKILL, PANEL, PICKER, 'components/wiki-detail-state-card.tsx', 'components/wiki-marks.tsx', 'components/wiki-filters.tsx'];

const TYPES = ['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact'] as const;
// The text between the tags, read without rewriting the markup.
const words = (html: string) => [...`>${html}<`.matchAll(/>([^<]+)</g)].map((found) => found[1]).join(' ').replace(/\s+/g, ' ').trim();

test('a kind of page has its own fixed colour pair, its word and an icon, and never the highlight', () => {
  const pairs = new Set<string>();
  for (const type of TYPES) {
    const { fg, bg, label } = WIKI_TYPE_VISUALS[type];
    assert.match(`${fg} ${bg}`, /^var\(--(person-tint-[1-6]-fg\) var\(--person-tint-[1-6]-bg|on-surface-variant\) var\(--surface-container-high)\)$/);
    pairs.add(bg);
    const tag = renderToStaticMarkup(createElement(WikiTypeTag, { type }));
    assert.equal(words(tag), label);
    assert.match(tag, /<svg /);
    assert.ok(tag.includes(`background:${bg}`) && tag.includes(`color:${fg}`));
    assert.doesNotMatch(tag, /--accent|--primary|--hl-/);
    // The square beside a title is decoration: the word is in the same row, so the kind is read once.
    const tile = renderToStaticMarkup(createElement(WikiTypeTile, { type }));
    assert.match(tile, /^<span aria-hidden="true"/);
    assert.doesNotMatch(tile, /aria-label|role=|title=/);
  }
  assert.equal(pairs.size, TYPES.length, 'no two kinds share a colour');
  // A kind the app does not know is shown as a fact, as before.
  assert.equal(words(renderToStaticMarkup(createElement(WikiTypeTag, { type: 'meeting' }))), 'Fact');
});

test('how far to trust a page is said in words, not only by a bar', () => {
  // The same limits as Stats: 80% and up is high and needs no bar, 50% and up is medium, under that low.
  for (const [value, pair, text] of [[0.92, null, '92% confidence'], [0.8, null, '80% confidence'], [0.79, 'review', '79% confidence'], [0.5, 'review', '50% confidence'], [0.3, 'blocked', '30% confidence']] as const) {
    const html = renderToStaticMarkup(createElement(ConfidenceMark, { value }));
    assert.equal(words(html), text);
    if (pair) assert.match(html, new RegExp(`var\\(--status-${pair}-fg\\)`));
    else assert.doesNotMatch(html, /data-confidence-bar/);
  }
  assert.equal(words(renderToStaticMarkup(createElement(DecisionState, { reversed: false }))), 'Active');
  assert.equal(words(renderToStaticMarkup(createElement(DecisionState, { reversed: true }))), 'Reversed');
});

test('where a memory sits is a neutral tag with the same words as before', () => {
  const route = (page: Parameters<typeof MemoryRouteBadge>[0]['page']) => renderToStaticMarkup(createElement(MemoryRouteBadge, { page }));
  assert.equal(words(route({ scope: 'user', space_id: null })), 'Personal memory');
  assert.equal(words(route({ scope: 'space', space_id: 's' })), 'Channel memory');
  assert.equal(words(route({ scope: 'org', space_id: null, origin_space_id: 's' })), 'Company memory from channel');
  assert.equal(words(route({ scope: 'org', space_id: null, origin_message_id: 'm' })), 'Company memory from chat');
  assert.equal(words(route({ scope: 'org', space_id: null })), 'Company memory');
  assert.doesNotMatch(route({ scope: 'user', space_id: null }), /#[0-9a-fA-F]{6}|--accent|--primary|--status-/);
});

test('one filter row holds the search, every kind and every scope', () => {
  assert.deepEqual(WIKI_TYPE_FILTERS.map((f) => f.value), ['all', ...TYPES]);
  assert.deepEqual(WIKI_SCOPE_FILTERS.map((f) => [f.value, f.label]), [['all', 'All scopes'], ['org', 'Company memory'], ['space', 'Channel context'], ['user', 'Personal']]);
  const html = renderToStaticMarkup(createElement(WikiFilters, { search: '', onSearch: () => {}, type: 'all', onType: () => {}, scope: 'user', onScope: () => {} }));
  assert.match(html, /placeholder="Search Knowledge"/);
  assert.match(html, /aria-label="Search Knowledge"/);
  assert.match(html, /aria-label="Type: All types"/);
  assert.match(html, /aria-label="Scope: Personal"/);
  assert.equal((html.match(/aria-haspopup="menu"/g) ?? []).length, 2);
  // Both are the shared filter pill, and only the one that narrows the list is marked.
  assert.equal((html.match(/class="deft-pill"/g) ?? []).length, 2);
  assert.equal((html.match(/data-active="true"/g) ?? []).length, 1);
  // The two menus share a box of their own, so on a narrow screen they move under the search together.
  const menus = /<div data-wiki-menus="true"[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '';
  assert.equal((menus.match(/aria-haspopup="menu"/g) ?? []).length, 2);
  assert.doesNotMatch(menus, /<input/);
});

test('the list has one row of views and keeps New on a phone', () => {
  const page = source(KNOWLEDGE);
  for (const view of ['pages', 'graph', 'activity', 'stats', 'doctor']) assert.match(page, new RegExp(`\\{ id: '${view}', label: '`));
  assert.match(page, /<WikiFilters\b/);
  // One of each: the old page drew the views, the scopes and the search twice, once for each width.
  assert.equal((page.match(/VIEWS\.map\(|<SegmentedTabs\b/g) ?? []).length, 1);
  assert.doesNotMatch(page, /mobileViewFilters|scopeFilters\.map|typeFilters\.map/);
  const header = /( *)<PageHeader\n[\s\S]*?\n\1\/>/.exec(page)![0];
  // Only the quiet line may step aside on a phone; knowledge-mounted.test.ts looks for the title and New there.
  assert.doesNotMatch(header, /\bcompact\b|hidden md:|(?<!max-)md:hidden/, 'the title and New are there at every width');
  assert.match(header, /<Plus[^>]*\/> New/);
  assert.match(header, /Export/);
});

test("a page's title is in the serif; the titles in lists are not", () => {
  const page = source(KNOWLEDGE);
  assert.match(page, /<h1 className="deft-doc-title[^"]*"/);
  assert.match(page, /<h2 className="deft-doc-title[^"]*"/, 'beside the map the same title is a second-level heading');
  assert.equal((page.match(/deft-doc-title/g) ?? []).length, 3, 'the title read (a page, or a page beside the map) and the title being edited');
  for (const file of [PANEL, SKILLS]) assert.doesNotMatch(source(file), /deft-doc-title|font-display/);
});

test('no raw colour, no text under 11px, no uppercase labels, no sparkles and no browser confirm', () => {
  for (const file of FILES) {
    const text = source(file);
    assert.deepEqual(text.match(/#[0-9a-fA-F]{6}\b|rgba?\(/g) ?? [], [], `${file}: raw colour`);
    assert.deepEqual([...text.matchAll(/text-\[(\d*\.?\d+)px\]/g)].filter((m) => Number(m[1]) < 11).map((m) => m[0]), [], `${file}: small text`);
    assert.doesNotMatch(text, /(?<![\w-])uppercase(?![\w-])/, file);
    assert.doesNotMatch(text, /\bSparkles?\b/, file);
    assert.doesNotMatch(text, /window\.confirm|(?<![\w$.])confirm\(/, file);
    assert.doesNotMatch(text, /147,\s*0,\s*10/, file);
  }
});

test('the two places that asked the browser to confirm use the shared dialog and name the thing', () => {
  assert.match(source(KNOWLEDGE), /<ConfirmDialog[\s\S]*?\$\{reversing\.title\}/);
  assert.match(source(SKILL), /<ConfirmDialog[\s\S]*?\$\{skill\.name\}/);
});

test('a list or a count that could not load says so, and is not shown as empty or zero', () => {
  const expect: Array<[string, RegExp[]]> = [
    [KNOWLEDGE, [/Activity could not be loaded\./, /Stats could not be loaded\./, /The health check could not be loaded\./, /The graph could not be loaded\./]],
    [SKILLS, [/Skills could not be loaded\./, /Install count could not be loaded/]],
    [SKILL, [/This skill could not be loaded\./, /Could not load/]],
    [PANEL, [/Knowledge could not be loaded\./]],
    [PICKER, [/Templates could not be loaded\./]],
  ];
  for (const [file, messages] of expect) for (const message of messages) assert.match(source(file), message, `${file} ${message}`);
  // A count of nothing that is known is shown as nothing, not left out.
  assert.match(source(SKILLS), /<SegmentedTabs[\s\S]{0,80}?showZero/);
  assert.doesNotMatch(source(SKILLS), /installed_on_agents: 0/);
  // Beside the menu a tablet has room for one card in a row: two broke a skill's name inside a word.
  assert.match(source(SKILLS), /grid-cols-1 lg:grid-cols-2 xl:grid-cols-3/);
  assert.doesNotMatch(source(SKILL), /installed_on_agents \?\? 0\} agents/);
});
