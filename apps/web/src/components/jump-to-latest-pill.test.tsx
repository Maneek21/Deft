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

test('final review I5: the pill is a deft button with a 44 px coarse-pointer tap area (deft-slim: 32 px seen); 30 px on desktop through deft-btn-sm', () => {
  const list = classes();
  assert.ok(list.includes('deft-btn'), 'the shared button class carries the floor');
  assert.ok(list.includes('deft-slim'), 'shown as a slim pill under a finger, its tap area still 44 px (170)');
  assert.ok(list.includes('deft-btn-sm'), 'the desktop size comes from the size modifier');
  assert.ok(!list.some((name) => /^min-[hw]-\[/.test(name)), 'never a min-size utility on a deft class');
  assert.ok(!list.includes('block'), 'display:block would leave the label at the top of the 44 px box');
  assert.ok(!list.some((name) => /^py-/.test(name)), 'the height comes from the deft classes, not padding');
});

test('the pill is a raised card with highlight text, not a second solid button beside Send; every colour is a name', () => {
  const html = renderToStaticMarkup(createElement(JumpToLatestPill, { onClick: () => {} }));
  const style = /style="([^"]*)"/.exec(html)?.[1] ?? '';
  assert.match(style, /background:var\(--surface-container\)/);
  assert.match(style, /(^|;)color:var\(--primary\)/);
  assert.doesNotMatch(style, /#[0-9a-fA-F]{3,8}\b/, 'no hex colour');
});

test('the pill says where it goes', () => {
  const html = renderToStaticMarkup(createElement(JumpToLatestPill, { onClick: () => {} }));
  assert.match(html, /Jump to latest/);
  assert.match(html, /^<button type="button"/);
});
