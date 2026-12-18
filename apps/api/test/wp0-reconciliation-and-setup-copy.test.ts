import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ORG_ID = 'org-wp0-recon';
const EMPLOYEE_ID = 'emp-recon-1';
const AGENT_USER_ID = 'user-agent-recon-1';
const SPACE_ID = 'space-recon-1';

let selectQueue: unknown[][] = [];

function makeSelectChain(rows: unknown[]) {
  const result = Promise.resolve(rows);
  const chain: any = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => result,
    then: result.then.bind(result),
    catch: result.catch.bind(result),
    finally: result.finally.bind(result),
  };
  return chain;
}

const mockDb = {
  select: () => makeSelectChain(selectQueue.shift() ?? []),
};

mock.module('../src/lib/db.js', {
  namedExports: {
    db: mockDb,
    createQueueWakeListenerConnector: () => async () => null,
    connectQueueWakeListener: async () => null,
    adaptQueueWakeListener: () => null,
    ordinaryPoolUsage: () => ({ max: 1, total: 0, idle: 0, waiting: 0 }),
    withDbAdvisoryLock: async (_k: unknown, fn: () => Promise<unknown>) => fn(),
    ADVISORY_LEASE_ACQUIRE_TIMEOUT_MS: 3_000,
    withDbAdvisoryLease: async (_k: unknown, fn: () => Promise<unknown>) => ({ acquired: true, value: await fn() }),
    writeUnderDbAdvisoryLease: async (_k: unknown, fn: () => Promise<unknown>) => fn(),
    closeDb: async () => undefined,
  },
});

const { reconcileAgentChannelRuntimeAttempt } = await import('../src/lib/agent-channel-reconciliation.js');
const { buildRuntimeSetup } = await import('../src/routes/agent-employees.js');

const here = dirname(fileURLToPath(import.meta.url));
const runtimeCatalogSource = readFileSync(
  resolve(here, '..', '..', 'web', 'src', 'lib', 'agent-runtime-catalog.ts'),
  'utf8',
);

describe('WP0 lost-response reconciliation message evidence and setup copy', () => {
  test('reconcileAgentChannelRuntimeAttempt counts committed messages as durable effects', async () => {
    const startedAt = new Date('2026-12-18T10:00:00.000Z');
    selectQueue = [
      // 1) attempt row
      [{ id: 'attempt-1', created_at: startedAt }],
      // 2) employee user_id
      [{ user_id: AGENT_USER_ID }],
      // 3) messageRows (event has space_id, no taskId)
      [{ id: 'msg-committed-1' }],
      // 4) actionRows (none)
      [],
    ];

    const result = await reconcileAgentChannelRuntimeAttempt({
      event: {
        id: 'evt-chat-1',
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        kind: 'message.created',
        source_kind: 'message',
        source_id: 'msg-source-1',
        space_id: SPACE_ID,
      } as any,
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      runtimeRequestKey: 'req-chat-1',
    });

    assert.ok(result);
    assert.equal(result.effects.messages.count, 1);
    assert.deepEqual(result.effects.messages.ids, ['msg-committed-1']);
    assert.equal(
      result.has_durable_effects,
      true,
      'a committed chat reply must mark has_durable_effects=true so uncertain handoff reconciliation does not reject it',
    );
  });

  test('reconcileAgentChannelRuntimeAttempt returns has_durable_effects=false when no effects were committed', async () => {
    const startedAt = new Date('2026-12-18T10:00:00.000Z');
    selectQueue = [
      [{ id: 'attempt-2', created_at: startedAt }],
      [{ user_id: AGENT_USER_ID }],
      [], // messageRows
      [], // actionRows
    ];

    const result = await reconcileAgentChannelRuntimeAttempt({
      event: {
        id: 'evt-chat-2',
        org_id: ORG_ID,
        agent_employee_id: EMPLOYEE_ID,
        kind: 'message.created',
        source_kind: 'message',
        source_id: 'msg-source-2',
        space_id: SPACE_ID,
      } as any,
      orgId: ORG_ID,
      employeeId: EMPLOYEE_ID,
      runtimeRequestKey: 'req-chat-2',
    });

    assert.ok(result);
    assert.equal(result.effects.messages.count, 0);
    assert.equal(result.has_durable_effects, false);
  });

  test('runtime setup instructions no longer tell operators or models to pass caller_employee_slug', () => {
    const genericSetup = buildRuntimeSetup({ name: 'Studio', slug: 'studio', runtime_kind: 'custom_mcp' }, 'nonce-1');
    const hermesSetup = buildRuntimeSetup({ name: 'Hermes', slug: 'hermes', runtime_kind: 'hermes' }, 'nonce-2');

    const allText = [
      ...genericSetup.setup_steps,
      ...genericSetup.troubleshooting,
      genericSetup.certification_prompt,
      ...hermesSetup.setup_steps,
      ...hermesSetup.troubleshooting,
      hermesSetup.certification_prompt,
      runtimeCatalogSource,
    ].join('\n');

    assert.equal(
      /caller_employee_slug/i.test(allText),
      false,
      'setup copy and runtime catalog must not instruct callers to pass caller_employee_slug (identity is bound from the token)',
    );
    assert.equal(
      /Tell the runtime its Deft caller slug/i.test(runtimeCatalogSource),
      false,
      'Codex runtime notes must not instruct operators to supply a caller slug',
    );
  });
});
