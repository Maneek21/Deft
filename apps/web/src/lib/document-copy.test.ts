import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  acceptLabel, changesCount, AGENT_EDIT_MODE_LABEL, AGENT_EDIT_MODE_DESCRIPTION, ROLE_DESCRIPTION, ROLE_LABEL, SHARE_ROLE_OPTIONS,
} from './document-copy';

test('the primary accept label follows the selected count', () => {
  assert.equal(acceptLabel(3, 3), 'Accept all');
  assert.equal(acceptLabel(2, 3), 'Accept 2 of 3');
  assert.equal(acceptLabel(0, 3), 'Choose a change to accept');
});

test('change counts use singular and plural', () => {
  assert.equal(changesCount(1), '1 change');
  assert.equal(changesCount(2), '2 changes');
});

test('every agent edit mode has a description', () => {
  for (const mode of Object.keys(AGENT_EDIT_MODE_LABEL) as Array<keyof typeof AGENT_EDIT_MODE_LABEL>) {
    assert.ok(AGENT_EDIT_MODE_DESCRIPTION[mode]);
  }
});

// CONN-B2: one set of role labels and descriptions for the three role menus.

test('every role has its description', () => {
  assert.deepEqual(ROLE_DESCRIPTION, {
    view: 'Can open and read.',
    comment: 'Can read and comment, but not change the text.',
    edit: 'Can change the text and share it.',
    full: 'Can edit and share, and manage the drive\'s members and settings.',
  });
  assert.equal(ROLE_LABEL.comment, 'Can comment', 'a commenter\'s chat card reads "Can comment"');
});

test('SHARE_ROLE_OPTIONS lists Can view, Can comment and Can edit in that order, each with its description, and never Full access', () => {
  assert.deepEqual(SHARE_ROLE_OPTIONS, [
    { value: 'view', label: 'Can view', description: 'Can open and read.' },
    { value: 'comment', label: 'Can comment', description: 'Can read and comment, but not change the text.' },
    { value: 'edit', label: 'Can edit', description: 'Can change the text and share it.' },
  ]);
  assert.ok(SHARE_ROLE_OPTIONS.every((option) => (option.value as string) !== 'full' && option.label !== ROLE_LABEL.full));
});

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('the Share dialog and the posting prompt take their role menu from SHARE_ROLE_OPTIONS; the drive members panel keeps Full access, with descriptions', () => {
  for (const path of ['../components/documents/document-share-dialog.tsx', '../components/documents/posting-prompt.tsx']) {
    const file = source(path);
    assert.ok(/import \{[^}]*\bSHARE_ROLE_OPTIONS\b[^}]*\} from '@\/lib\/document-copy'/.test(file), `${path} imports SHARE_ROLE_OPTIONS`);
    assert.ok(/options=\{SHARE_ROLE_OPTIONS\}/.test(file), `${path} hands SHARE_ROLE_OPTIONS to its menu`);
    assert.ok(!/\(\[\s*'view',\s*'comment',\s*'edit'\s*\] as const\)/.test(file), `${path} keeps no role list of its own`);
  }
  const panel = source('../components/drive/drive-members-panel.tsx');
  assert.ok(/\(\['full', 'edit', 'comment', 'view'\] as const\)\s*\.map\(\(value\) => \(\{ value, label: ROLE_LABEL\[value\], description: ROLE_DESCRIPTION\[value\] \}\)\)/.test(panel),
    'the drive members panel lists full, edit, comment and view, each with its description');
});
