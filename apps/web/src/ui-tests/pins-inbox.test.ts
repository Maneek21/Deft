import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Pins on the Notifications page (/inbox), split out of lib/theme-contrast.test.ts (170). The colour pairs they rely on
// are measured there; these hold the components to those pairs.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

test("DOCS-UI verify2 V21: the Notifications counts keep the shared tab's colours", () => {
  // The lists are the shared tabs (170): their counts, and the pairs of colours, are SegmentedTabs' and globals.css's.
  const page = read('../app/(app)/inbox/page.tsx');
  const start = page.indexOf('<SegmentedTabs');
  const lanes = page.slice(start, page.indexOf('/>\n          )}', start));
  assert.ok(start > 0 && lanes.length > 0);
  for (const [id, label] of [['needs_you', 'Needs you'], ['updates', 'Updates']]) {
    assert.ok(lanes.includes(`{ id: '${id}', label: '${label}', count: count('${id}') }`), `the ${id} count is a plain number`);
  }
  assert.ok(lanes.includes("id: 'activity', label: 'Activity'"));
  assert.doesNotMatch(lanes, /opacity|style=|text-\[(?:#|var|rgb)|text-(?:white|black|gray)|bg-/, 'no fade or colour override on a list');
  assert.match(page, /const count = \(of: AttentionLane\) => \(isLoading \|\| error \? undefined : counts\[of\]\.count\)/, 'a count that failed is not shown as zero');
});
