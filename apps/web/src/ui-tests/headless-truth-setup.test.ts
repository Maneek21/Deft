import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\s+/g, ' ');
const page = read('../app/(app)/settings/mcp-access/page.tsx');
const guide = read('../../../../docs/getting-started.md').split('## Connect an AI client')[1]!.split('## ')[0]!;
const settings = page.split('id="connections-heading"')[1]!.split('</p>')[0]!;
const detail = (id: string) => page.split("id: '" + id + "'")[1]!.split('detail:')[1]!.split("',")[0]!;
const label = (scope: string) => page.split("'" + scope + "': '")[1]!.split("'")[0]!;

for (const [name, copy] of [['Your connections', settings], ['Getting started', guide]]) {
  test(name + ' explains access and when to open Deft', () => {
    for (const cue of [/read-only/i, /request write access/i, /account/i, /ask.*updates/i, /suggestion/i,
      /chat corrections/i, /who can open/i, /uploads/i, /meeting invitations/i, /room membership/i]) {
      assert.match(copy!, cue);
    }
  });
}

test('Operate discloses collaboration and workspace actions in the summary', () => {
  for (const capability of [/tasks/i, /post messages/i, /wiki/i, /app records/i, /edit Drive documents/i,
    /calendar/i, /inbox/i, /approvals/i, /projects/i, /agents/i]) {
    assert.match(detail('operate'), capability);
  }
});

test('App policies and bulk proposals still apply to personal connections', () => {
  assert.match(guide, /App approval policies/i);
  assert.match(guide, /bulk.*proposals.*approval in Deft/i);
  assert.match(detail('apps'), /approval policies/i);
  assert.match(label('write:modules'), /bulk.*approval/i);
});

for (const [name, copy] of [['Read and answer', detail('read')], ['read:workspace', label('read:workspace')]] as const) {
  test(name + ' includes accessible Drive documents', () => {
    assert.match(copy, /read.*Drive documents.*can (open|access)/i);
    assert.doesNotMatch(copy, /edit|suggest/i);
  });
}
for (const [name, copy] of [['Operate', detail('operate')], ['write:workspace', label('write:workspace')]] as const) {
  test(name + ' explains document changes and review', () => {
    assert.match(copy, /edit Drive documents.*suggestion/i);
  });
}

const steps = page.split('const remoteSteps = isClaudeConnector')[1]!.split('const claudeConnectorFields')[0]!.split('] : [');
for (const [index, id, client] of [[0, 'claude-desktop', 'Claude'], [1, 'remote-web', 'ChatGPT']] as const) {
  test(client + ' explains eligibility and read and write access', () => {
    assert.match(detail(id), /account/i);
    assert.doesNotMatch(detail(id), /Pro currently/);
    assert.ok(steps[index]!.includes(client));
    assert.match(steps[index]!, /read-only/i);
    assert.match(steps[index]!, /write permissions/i);
  });
}
