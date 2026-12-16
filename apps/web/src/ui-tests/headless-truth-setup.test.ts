import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

for (const [name, path] of [
  ['Personal AI connections', '../app/(app)/settings/mcp-access/page.tsx'],
  ['Getting started', '../../../../docs/getting-started.md'],
] as const) {
  test(name + ' explains access and when to open Deft', () => {
    const copy = readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\s+/g, ' ');
    for (const cue of [/read-only/i, /request write access/i, /account/i, /ask.*updates/i, /suggestion/i,
      /chat corrections/i, /sharing/i, /uploads/i, /meeting invitations/i, /room membership/i]) {
      assert.ok(cue.test(copy), String(cue));
    }
    assert.doesNotMatch(copy, /ChatGPT Pro currently|for headless use/);
  });
}
