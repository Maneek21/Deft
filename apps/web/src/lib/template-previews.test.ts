import assert from 'node:assert/strict';
import test from 'node:test';
import { BUILT_IN_TEMPLATES } from '@deft/doc-schema/templates-data';
import { TEMPLATE_DESCRIPTION, templateHasActionItems, templateHasContents, templateHeadings } from './template-previews';

// The gallery's previews and descriptions (DOCS-UI U12b, design 3.11), drawn
// from the browser-safe built-in template definitions.

test('every built-in template has a description and at least three headings', () => {
  assert.ok(BUILT_IN_TEMPLATES.length >= 6);
  for (const { key } of BUILT_IN_TEMPLATES) {
    assert.ok(TEMPLATE_DESCRIPTION[key]?.trim(), `${key} has a description`);
    assert.ok(templateHeadings(key).length >= 3, `${key} has at least 3 headings`);
  }
  assert.equal(TEMPLATE_DESCRIPTION.meeting_notes, 'Attendees, agenda, notes, decisions and action items.');
  assert.equal(TEMPLATE_DESCRIPTION.handbook_page, 'Purpose, how it works, who to ask, with a table of contents.');
});

test('the headings come in order from the template markdown', () => {
  assert.deepEqual(templateHeadings('meeting_notes'), ['Attendees', 'Agenda', 'Notes', 'Decisions', 'Action items']);
  assert.deepEqual(templateHeadings('retro'), ['What went well', "What didn't", 'Ideas', 'Action items']);
});

test('meeting notes and retro have action items; the handbook page has a table of contents', () => {
  assert.equal(templateHasActionItems('meeting_notes'), true);
  assert.equal(templateHasActionItems('retro'), true);
  assert.equal(templateHasActionItems('spec'), false);
  assert.equal(templateHasContents('handbook_page'), true);
  assert.equal(templateHasContents('meeting_notes'), false);
});

test('an unknown key has no headings, no action items, no contents and no description', () => {
  assert.deepEqual(templateHeadings('not_a_template'), []);
  assert.equal(templateHasActionItems('not_a_template'), false);
  assert.equal(templateHasContents('not_a_template'), false);
  assert.equal(TEMPLATE_DESCRIPTION.not_a_template, undefined);
});
