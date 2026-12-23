import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { HeartbeatSummaryTiles } from './heartbeat-summary-tiles';

test('the tiles count scheduled checks and show no money, also when an older row has a cost', () => {
  const summary = { total_cents: 250, total_actions: 4, turn_count: 12 };
  const html = renderToStaticMarkup(<HeartbeatSummaryTiles summary={summary} />);
  assert.match(html, /Checks in 24 hours<\/div><div[^>]*>12</);
  assert.match(html, /Checks that gave it work<\/div><div[^>]*>4</);
  assert.doesNotMatch(html, /cost|\$|2\.50/i);
});
