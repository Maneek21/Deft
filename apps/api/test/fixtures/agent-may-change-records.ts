import { randomUUID } from 'node:crypto';

/** Gives an agent of a test a key with "Can change records in apps", as an owner or admin does in Settings. */
export async function agentMayChangeRecords(orgId: string, employeeId: string): Promise<void> {
  const [{ db }, { mcpTokens }] = await Promise.all([import('../../src/lib/db.js'), import('@deft/db/schema')]);
  await db.insert(mcpTokens).values({ org_id: orgId, agent_employee_id: employeeId, principal_kind: 'agent', name: 'Test key',
    token_hash: `test-key-${randomUUID()}`, token_prefix: `test-${randomUUID().slice(0, 12)}`, scopes: ['read:modules', 'write:modules'] });
}
