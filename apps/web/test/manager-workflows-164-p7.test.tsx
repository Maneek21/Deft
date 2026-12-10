/**
 * Release 164, package P7 (017): the Task rules page hides its write controls
 * from guests (the API refuses a guest's rule writes).
 *
 * Superseded in part by #713 (lane SECFIX): a rule acts on every task in the
 * workspace, so only an owner or admin writes one. 164 P7 let a member keep
 * the write controls; a member now loses them as a guest does.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const page = () => readFileSync(new URL('../src/app/(app)/settings/workflows/page.tsx', import.meta.url), 'utf8');

test('017: guests, and since #713 members, lose the task rule write controls', () => {
  // Read, not imported, so the file reads the same before and after the fix
  // (an import of a module that does not exist yet fails the app boundary check).
  const helper = readFileSync(new URL('../src/lib/workflow-rules-access.ts', import.meta.url), 'utf8');
  assert.ok(helper.includes('export function canWriteWorkflowRules(role: string | null | undefined): boolean'));
  // Owners and admins: yes. Members (#713), guests, and an unknown role (not loaded yet): no.
  assert.ok(helper.includes("return role === 'owner' || role === 'admin';"));
});

test('017: the Task rules page gates New task rule, the create form, Active/Paused and Delete', () => {
  const source = page();
  assert.match(source, /canWriteWorkflowRules\(user\?\.role\)/);
  assert.match(source, /canWrite && !creating && \(/, 'New task rule button');
  assert.match(source, /canWrite && creating && \(/, 'create form');
  assert.match(source, /\{canWrite && \(\s*<div className="flex items-center gap-2">/, 'row controls');
});
