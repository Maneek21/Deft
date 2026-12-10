import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILT_IN_TEMPLATES as fromData } from '../src/templates-data.js';
import { BUILT_IN_TEMPLATES as fromRoot } from '../src/index.js';

// A literal copy of BUILT_IN_TEMPLATES as templates.ts built it at 4e8b6d7d,
// before the definitions moved to the import-free templates-data.ts (DOCS-UI U12a).
const AT_4E8B6D7D = [
  {
    key: 'meeting_notes',
    title: 'Meeting notes',
    markdown: '## Attendees\n\n## Agenda\n\n## Notes\n\n## Decisions\n\n## Action items\n\n- [ ] \n',
  },
  {
    key: 'spec',
    title: 'Spec',
    markdown: '## Summary\n\n## Problem\n\n## Goals\n\n## Non-goals\n\n## Design\n\n## Open questions\n\n',
  },
  {
    key: 'one_on_one',
    title: '1:1',
    markdown: '## Check-in\n\n## Topics\n\n## Feedback\n\n## Action items\n\n- [ ] \n',
  },
  {
    key: 'retro',
    title: 'Retro',
    markdown: "## What went well\n\n## What didn't\n\n## Ideas\n\n## Action items\n\n- [ ] \n",
  },
  {
    key: 'proposal',
    title: 'Proposal',
    markdown: '## Overview\n\n## Scope\n\n## Timeline\n\n## Pricing\n\n## Next steps\n\n',
  },
  {
    key: 'handbook_page',
    title: 'Handbook page',
    markdown: '<div data-table-of-contents></div>\n\n## Purpose\n\n## How it works\n\n## Who to ask\n\n## Related pages\n\n',
  },
];

test('the root entry re-exports the same template array as the browser-safe subpath', () => {
  assert.equal(fromRoot, fromData);
});

test('the template keys, titles and Markdown are byte for byte those at 4e8b6d7d', () => {
  assert.equal(JSON.stringify(fromData), JSON.stringify(AT_4E8B6D7D));
});
