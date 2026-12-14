import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CalendarHeader } from '@/components/calendar/calendar-header';

// DOCS-UI polish2 P9 (visual review: three filled violet pills compete in the calendar header). New event is the one
// filled primary; Today is a quiet secondary; the view switcher is a segmented control whose chosen view is marked by
// aria-pressed and an --outline border (3:1 against the switcher, above), not a violet fill.
test('polish2 P9: in the calendar header only New event is filled; Today and the views are quiet; the chosen view is marked', () => {
  const html = renderToStaticMarkup(createElement(CalendarHeader, {
    view: 'day', anchor: new Date('2026-12-01T12:00:00Z'),
    onPrev() {}, onNext() {}, onToday() {}, onViewChange() {}, onNewEvent() {},
  }));
  const buttons = [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
  const named = (text: string) => {
    // The button's text is its text nodes joined (extracted, not tag-stripped, so no partial-tag remainder is possible).
    const textOf = (b: string) => [...b.matchAll(/>([^<>]*)</g)].map((m) => m[1]).join('').trim();
    const found = buttons.find((b) => textOf(b) === text);
    assert.ok(found, `the ${text} button`);
    return found;
  };
  const filled = buttons.filter((b) => /background:\s*var\(--accent-fill\)/.test(b));
  assert.equal(filled.length, 1, 'one filled primary');
  assert.match(filled[0]!, /New event/);
  for (const label of ['Today', 'Month', 'Week', 'Day']) {
    assert.doesNotMatch(named(label), /var\(--primary-container\)|color:\s*white/, `${label} isn't a violet pill`);
  }
  assert.match(named('Day'), /aria-pressed="true"/);
  assert.match(named('Day'), /border:\s*1px solid var\(--outline\)/);
  assert.match(named('Week'), /aria-pressed="false"/);
  assert.match(named('Today'), /color:\s*var\(--on-surface\)/);
});
