import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { uiTestParts } from './run-ui-tests.mjs';

// Checks that the path classifiers in ci.yml and security.yml stay in step.
// Run by the core part of Type Check.

const read = (name) =>
  readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const ciJobs = read('ci.yml').split(/\n(?=  [\w-]+:\n)/);
function ciJob(id) {
  const job = ciJobs.find((block) => block.startsWith(`  ${id}:\n`));
  assert.ok(job, `missing CI job ${id}`);
  return job;
}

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
  const job = ciJob('typecheck');
  const steps = job.slice(job.indexOf('\n    steps:\n'));
  const first = steps.slice(0, steps.indexOf('\n      - ', 12));
  assert.match(first, /- name: Refuse evidence pull requests/);
  assert.ok(first.includes(`if: \${{ ${EVIDENCE_HEAD} }}`));
  assert.match(first, /exit 1/);
  assert.doesNotMatch(first, /actions\/checkout/);
  assert.match(job, /^    if: always\(\)$/m);
});

test('Type Check requires every part to succeed, even when a prerequisite skips them', () => {
  const gate = ciJob('typecheck');
  assert.match(gate, /^    name: Type Check$/m);
  assert.match(gate, /^    needs: \[changes, typecheck-core, typecheck-ui, typecheck-web\]$/m);
  assert.match(gate, /run: \|\n          set -e\n/);
  for (const id of ['changes', 'typecheck-core', 'typecheck-ui', 'typecheck-web']) {
    assert.ok(gate.includes(`test "\${{ needs.${id}.result }}" = success`), id);
  }
});

test('docs-only parts succeed without a checkout and keep expensive downstream jobs off', () => {
  for (const id of ['typecheck-core', 'typecheck-ui', 'typecheck-web']) {
    const [header, docs, ...work] = ciJob(id).split('\n      - ');
    assert.match(header, /^    needs: \[release-scope, check-app-boundary, changes\]$/m);
    assert.doesNotMatch(header, /^    if:/m);
    assert.match(docs, /if: needs\.changes\.outputs\.docs_only == 'true'/);
    assert.match(docs, /run: echo /);
    assert.ok(work.length > 0);
    for (const step of work) assert.match(step, /^if: needs\.changes\.outputs\.docs_only != 'true'\n/);
  }
  assert.ok(ciJob('typecheck').includes('docs_only: ${{ needs.changes.outputs.docs_only }}'));
  for (const id of ['build', 'versioned-upgrade', 'hermes-release-gate']) {
    assert.ok(ciJob(id).includes("needs.typecheck.outputs.docs_only != 'true'"), id);
  }
  const smoke = ciJob('docker-build');
  assert.match(smoke, /^    name: Production Image \+ Browser Smoke$/m);
  assert.match(smoke, /^    needs: \[release-scope, check-app-boundary, changes\]$/m);
  assert.match(smoke, /^    if: needs\.changes\.outputs\.docs_only != 'true'$/m);
});

test('Test API covers the full shard range and the conditional Sheets-off run', () => {
  const shard = ciJob('test-shard');
  const indices = JSON.parse(shard.match(/^        shard: (\[.*\])$/m)[1]);
  assert.deepEqual(indices, Array.from({ length: indices.length }, (_, i) => i + 1));
  const selector = '${{ matrix.shard }}/' + indices.length;
  assert.ok(shard.includes(`name: Test API (shard ${selector})`));
  assert.ok(shard.includes(`DEFT_API_TEST_SHARD: ${selector}\n`));
  const gate = ciJob('test');
  assert.match(gate, /^    name: Test API$/m);
  assert.match(gate, /^    needs: \[test-shard, test-sheets-off, changes\]$/m);
});

test('Shared UI runs every part, and one failed part fails the job Type Check reads', () => {
  const job = ciJob('typecheck-ui');
  const parts = JSON.parse(job.match(/^        part: (\[.*\])$/m)[1]);
  assert.deepEqual(parts, uiTestParts().map((_, index) => index + 1));
  const selector = '${{ matrix.part }}/' + parts.length;
  assert.ok(job.includes(`    name: Shared UI (part ${selector})\n`));
  assert.ok(job.includes(`        run: node scripts/run-ui-tests.mjs ${selector}\n`));
  assert.match(job, /^      fail-fast: false$/m);
  assert.doesNotMatch(job, /continue-on-error|^ +(exclude|include):/m);
});
