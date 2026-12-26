import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isProjectNoteTooLong, MAX_PROJECT_NOTE_LENGTH, projectNoteText, projectNoteTokens, projectUpdateAgeDays } from '../src/project-health.js';

test('a note reads as lines, with a mention as its token or its kind', () => {
  const note = '<p>Launch is <strong>on</strong> time.</p><ul><li><p>Ask [[deft:person:abc]]</p></li></ul>';
  assert.equal(projectNoteTokens(note).replace(/\n+/g, '|'), 'Launch is on time.|Ask [[deft:person:abc]]');
  assert.match(projectNoteText(note), /Ask @Person$/);
  assert.equal(projectNoteText('<p></p>'), '');
});

test('the length counts what is read, not the formatting', () => {
  const full = 'a'.repeat(MAX_PROJECT_NOTE_LENGTH);
  assert.equal(isProjectNoteTooLong(`<p><strong>${full}</strong></p>`), false);
  assert.equal(isProjectNoteTooLong(`<p>${full}b</p>`), true);
  assert.equal(isProjectNoteTooLong(`<p>${'<br>'.repeat(20_000)}</p>`), true);
});

test('age is in whole days', () => {
  const now = Date.parse('2026-12-24T12:00:00Z');
  assert.equal(projectUpdateAgeDays('2026-12-10T12:00:00Z', now), 14);
  assert.equal(projectUpdateAgeDays('2026-12-10T12:00:01Z', now), 13);
  assert.equal(projectUpdateAgeDays('2026-12-25T12:00:00Z', now), 0);
});
