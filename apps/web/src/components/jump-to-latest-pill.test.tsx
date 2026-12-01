import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { JumpToLatestPill } from './jump-to-latest-pill';

// "Jump to latest" (plan Task U14; design 3.5, O2): right-aligned below
// 768 px so it never covers "Review in document", centred from `md` up. The
// overlap itself needs the whole chat with a scrolled history: the browser
// pass (Verification V9) checks it at 390×844. Here, the classes.

function classes(): string[] {
  const html = renderToStaticMarkup(createElement(JumpToLatestPill, { onClick: () => {} }));
  const found = /class="([^"]*)"/.exec(html);
  assert.ok(found, 'the pill has classes');
  return found[1]!.split(/\s+/);
}

test('the pill sits at the right below md, and is centred from md up', () => {
  const list = classes();
  assert.ok(list.includes('right-4'), 'right-aligned on a phone');
  assert.ok(list.includes('md:left-1/2'), 'centred from md up');
  assert.ok(list.includes('md:-translate-x-1/2'));
  assert.ok(list.includes('md:right-auto'));
  assert.ok(!list.includes('left-1/2'), 'no bare left-1/2: below md it would centre the pill over the card');
  assert.ok(!list.includes('-translate-x-1/2'), 'no bare -translate-x-1/2');
});

test('DOCS-UI polish (U14): the text colour is the primary-container token pair, never a hex colour', () => {
  const html = renderToStaticMarkup(createElement(JumpToLatestPill, { onClick: () => {} }));
  const style = /style="([^"]*)"/.exec(html)?.[1] ?? '';
  assert.match(style, /background:var\(--primary-container\)/);
  assert.match(style, /(^|;)color:var\(--on-primary-container\)/);
  assert.doesNotMatch(style, /#[0-9a-fA-F]{3,8}\b/, 'no hex colour');
});

test('the pill says where it goes', () => {
  const html = renderToStaticMarkup(createElement(JumpToLatestPill, { onClick: () => {} }));
  assert.match(html, /Jump to latest/);
  assert.match(html, /^<button type="button"/);
});
