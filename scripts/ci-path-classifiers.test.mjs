import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Checks that the path classifiers in ci.yml and security.yml stay in step.
// Run by CI's Type Check job.

const read = (name) =>
  readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// The `run: |` body of the step with this id: the lines after `run: |` that are
// indented at least as deep as the body (empty lines included).
function stepRun(workflow, id) {
  const at = workflow.indexOf(`\n        id: ${id}\n`);
  assert.notEqual(at, -1, `no step with id ${id}`);
  const marker = '\n        run: |\n';
  const runAt = workflow.indexOf(marker, at);
  assert.notEqual(runAt, -1, `step ${id} has no run block`);
  const body = [];
  for (const line of workflow.slice(runAt + marker.length).split('\n')) {
    if (line !== '' && !line.startsWith('          ')) break;
    body.push(line);
  }
  return body.join('\n').trimEnd();
}

const EVIDENCE_HEAD =
  "(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && " +
  "(startsWith(github.head_ref, 'evidence/') || endsWith(github.head_ref, '-evidence')))";

test('CI and Security classify docs-only pull requests with the same script', () => {
  const ci = stepRun(read('ci.yml'), 'classify');
  const security = stepRun(read('security.yml'), 'classify');
  assert.match(ci, /docs_only=\$result/);
  assert.equal(security, ci);
});

test('every evidence-head rule is the same, and never matches a fork', () => {
  for (const name of ['ci.yml', 'security.yml', 'artifact-smoke.yml']) {
    const lines = read(name).split('\n').filter((line) => line.includes('github.head_ref'));
    assert.ok(lines.length > 0, `${name} has no evidence-head rule`);
    for (const line of lines) assert.ok(line.includes(EVIDENCE_HEAD), `${name}: ${line.trim()}`);
  }
});

test('Type Check fails, rather than skips, for an evidence head', () => {
  const ci = read('ci.yml');
  const job = ci.slice(ci.indexOf('\n  typecheck:\n'), ci.indexOf('\n  pdf-viewer:\n'));
  const steps = job.slice(job.indexOf('\n    steps:\n'));
  const first = steps.slice(0, steps.indexOf('\n      - ', 12));
  assert.match(first, /- name: Refuse evidence pull requests/);
  assert.ok(first.includes(`if: \${{ ${EVIDENCE_HEAD} }}`));
  assert.match(first, /exit 1/);
  assert.doesNotMatch(first, /actions\/checkout/);
  const jobIf = job.slice(job.indexOf('\n    if: >-\n'), job.indexOf('\n    steps:\n'));
  assert.ok(jobIf.includes(`(${EVIDENCE_HEAD} ||`), 'Type Check must run for an evidence head');
});
