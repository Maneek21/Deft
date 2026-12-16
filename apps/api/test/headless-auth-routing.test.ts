import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { resolveMcpPrincipal } from '../src/lib/mcp-token.js';

// Exercise Drizzle's actual query generation without opening a connection.
for (const [prefix, tables] of [
  ['deft_oat_', ['oauth_access_tokens']],
  ['deft_mcp_', ['mcp_tokens']],
  ['deft_ort_', []],
  ['deft_oac_', []],
  ['legacy-', ['mcp_tokens', 'agent_employees']],
] as const) {
  test(`unknown ${prefix} credential reads only its candidate tables`, async (t) => {
    const reads: string[] = [];
    t.mock.method(pg.Pool.prototype, 'query', async ({ text }: { text: string }) => {
      reads.push(/from "([^"]+)"/i.exec(text)?.[1] ?? 'unexpected statement');
      return { rows: [] };
    });
    const bearer = prefix + randomBytes(32).toString('base64url');
    await assert.rejects(resolveMcpPrincipal(bearer), {
      status: 401, code: 'unauthorized', message: 'Invalid bearer token',
    });
    assert.deepEqual(reads, tables);
  });
}
