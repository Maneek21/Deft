import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CalendarHeader } from '@/components/calendar/calendar-header';

// DOCS-UI verify V20: the chat and calendar chrome take the app's 44 px touch
// floor (globals.css, under `(pointer: coarse), (max-width: 720px)`) through
// the shared classes, so a desktop pointer keeps today's sizes. Static checks
// of the classes; the floor itself is measured in the mounted tests.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

/** The class attribute of every element of `tag` in `html`. */
const classesOf = (html: string, tag: string) => [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>`, 'g'))]
  .map((match) => /class="([^"]*)"/.exec(match[0])?.[1] ?? '');

test('V20: every calendar header button (Previous, Next, Today, New event, Month, Week, Day) takes the touch floor', () => {
  const html = renderToStaticMarkup(createElement(CalendarHeader, {
    view: 'day', anchor: new Date('2026-12-01T12:00:00Z'),
    onPrev() {}, onNext() {}, onToday() {}, onViewChange() {}, onNewEvent() {},
  }));
  const buttons = classesOf(html, 'button');
  assert.equal(buttons.length, 7);
  for (const classes of buttons) assert.ok(classes.split(/\s+/).includes('deft-control'), `button class "${classes}"`);
});

test('V20: the composer\'s phone buttons ("Open composer actions", the inline send or "Record voice memo") take the touch floor', () => {
  const source = read('../components/rich-composer.tsx');
  for (const label of ['aria-label="Open composer actions"', "aria-label={hasContent ? 'Send message' : 'Record voice memo'}"]) {
    const at = source.indexOf(label);
    assert.ok(at > 0, label);
    const element = source.slice(source.lastIndexOf('<button', at), source.indexOf('</button>', at));
    assert.match(element, /className="[^"]*\bdeft-control\b/, `${label} has deft-control`);
  }
});

test('V20: the chat header\'s pills (Mute, Catch up, the knowledge panel) are 44×44 under the floor: .deft-pill is in the !important floor rule', () => {
  const css = read('../app/globals.css');
  const floor = /@media \(pointer: coarse\), \(max-width: 720px\) \{\s*([^{}]*)\{\s*min-height: 44px !important;\s*min-width: 44px !important;\s*\}/.exec(css);
  assert.ok(floor, 'the floor rule');
  const selectors = floor[1]!.split(',').map((s) => s.trim());
  for (const selector of ['.deft-btn', '.deft-control', '.deft-icon-button', '.deft-pill']) assert.ok(selectors.includes(selector), `${selector} in the floor`);
  const chat = read('../components/space-chat.tsx');
  for (const label of ["title={isMuted ? 'Unmute channel' : 'Mute channel'}", 'aria-label="Catch up on this space"', "aria-label={showKnowledge ? 'Close knowledge panel' : 'Open knowledge panel'}"]) {
    const at = chat.indexOf(label);
    assert.ok(at > 0, label);
    const element = chat.slice(chat.lastIndexOf('<button', at), chat.indexOf('</button>', at));
    assert.match(element, /className="[^"]*\bdeft-pill\b/, `${label} is a deft-pill`);
  }
});
