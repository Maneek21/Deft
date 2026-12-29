/**
 * Regression test: Defty's "which project?" clarification for create_task in a
 * shared room must never name projects hidden from any reader in the room (such
 * as a guest), while leaving a member's own direct chat with Defty unchanged.
 *
 * Run against a disposable DB:
 *   DATABASE_URL=postgres://postgres:postgres@localhost:5432/deft_test \
 *   DEFT_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/deft_test \
 *   pnpm --filter @deft/api exec tsx --test test/defty-shared-project-clarification-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import pg from 'pg';

import { closeDb } from '../src/lib/db.js';
import { deftyConversationAudience } from '../src/lib/defty-audience.js';
import { env } from '../src/lib/env.js';
import { DEFTY_EMAIL } from '../src/lib/defty-identity.js';
import { handleAgentReply, resolvePendingActionTargets } from '../src/workers/handlers/agent-reply.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const testDatabaseUrl = safeTestDatabaseUrl();
const canRun = Boolean(testDatabaseUrl);

after(async () => {
  await closeDb();
});

type Fixture = {
  client: pg.Client;
  orgId: string;
  memberId: string;
  guestId: string;
  deftyUserId: string;
  sharedRoomId: string;
  guestRoomId: string;
  deftyDmId: string;
  runTag: string;
  addProject: (name: string, prefix: string, opts?: { linkedSpaceId?: string }) => Promise<string>;
};

async function withFixture(run: (f: Fixture) => Promise<void>) {
  assert.ok(testDatabaseUrl, 'disposable DEFT_TEST_DATABASE_URL matching DATABASE_URL is required');
  const client = new pg.Client({ connectionString: testDatabaseUrl });
  await client.connect();

  const runTag = randomUUID().slice(0, 8);
  const orgId = randomUUID();
  const memberId = randomUUID();
  const guestId = randomUUID();
  const deftyUserId = randomUUID();
  const sharedRoomId = randomUUID();
  const guestRoomId = randomUUID();
  const deftyDmId = randomUUID();

  try {
    await client.query(
      'INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)',
      [orgId, `Defty Project Clarification ${runTag}`, `defty-proj-clar-${runTag}`],
    );
    await client.query(
      'INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, $3, $4, false, true)',
      [memberId, `member-${runTag}@clar.test`, 'Member Ask', 'human'],
    );
    await client.query(
      'INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, $3, $4, false, true)',
      [guestId, `guest-${runTag}@clar.test`, 'Guest Reader', 'human'],
    );
    const existingDefty = await client.query('SELECT id FROM users WHERE email = $1 LIMIT 1', [DEFTY_EMAIL]);
    const resolvedDeftyUserId = (existingDefty.rows[0]?.id as string | undefined) ?? deftyUserId;
    if (!existingDefty.rows[0]) {
      await client.query(
        'INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES ($1, $2, $3, $4, true, true)',
        [resolvedDeftyUserId, DEFTY_EMAIL, 'Defty', 'agent'],
      );
    }

    await client.query(
      'INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)',
      [randomUUID(), orgId, memberId, 'member'],
    );
    await client.query(
      'INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)',
      [randomUUID(), orgId, guestId, 'guest'],
    );
    await client.query(
      'INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)',
      [randomUUID(), orgId, resolvedDeftyUserId, 'member'],
    );

    // Shared private room with member, guest, and Defty.
    await client.query(
      "INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)",
      [sharedRoomId, orgId, `shared-client-${runTag}`, memberId],
    );
    for (const uid of [memberId, guestId, resolvedDeftyUserId]) {
      await client.query(
        'INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)',
        [randomUUID(), sharedRoomId, uid],
      );
    }

    // Separate room the guest is also in, used to make a project visible to the guest
    // without linking it to sharedRoomId itself.
    await client.query(
      "INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)",
      [guestRoomId, orgId, `guest-portal-${runTag}`, memberId],
    );
    for (const uid of [memberId, guestId]) {
      await client.query(
        'INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)',
        [randomUUID(), guestRoomId, uid],
      );
    }

    // Member's own 1:1 DM with Defty (not shared with any other reader).
    await client.query(
      "INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'dm', $4)",
      [deftyDmId, orgId, `dm-defty-${runTag}`, memberId],
    );
    for (const uid of [memberId, resolvedDeftyUserId]) {
      await client.query(
        'INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)',
        [randomUUID(), deftyDmId, uid],
      );
    }

    const addProject = async (name: string, prefix: string, opts?: { linkedSpaceId?: string }) => {
      const id = randomUUID();
      await client.query(
        'INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, $5)',
        [id, orgId, name, prefix, memberId],
      );
      if (opts?.linkedSpaceId) {
        await client.query(
          'INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)',
          [randomUUID(), id, opts.linkedSpaceId],
        );
      }
      return id;
    };

    await run({
      client,
      orgId,
      memberId,
      guestId,
      deftyUserId: resolvedDeftyUserId,
      sharedRoomId,
      guestRoomId,
      deftyDmId,
      runTag,
      addProject,
    });
  } finally {
    try {
      await client.query('DELETE FROM agent_actions WHERE org_id = $1', [orgId]);
      await client.query('DELETE FROM messages WHERE org_id = $1', [orgId]);
      await client.query('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = $1)', [orgId]);
      await client.query('DELETE FROM projects WHERE org_id = $1', [orgId]);
      await client.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [[sharedRoomId, guestRoomId, deftyDmId]]);
      await client.query('DELETE FROM spaces WHERE org_id = $1', [orgId]);
      await client.query('DELETE FROM org_members WHERE org_id = $1', [orgId]);
      await client.query('DELETE FROM orgs WHERE id = $1', [orgId]);
      await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[memberId, guestId, deftyUserId]]);
    } finally {
      await client.end();
    }
  }
}

test('shared room with a guest never lists hidden projects in create_task clarification and asks plainly when none are visible', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (f) => {
    const secretA = `Secret Board Merger ${f.runTag}`;
    const secretB = `Executive Comp Review ${f.runTag}`;
    await f.addProject(secretA, 'SBM');
    await f.addProject(secretB, 'ECR');

    const sharedAudience = await deftyConversationAudience(f.orgId, f.sharedRoomId, f.memberId);
    assert.equal(sharedAudience.shared, true);

    const draft = [{ action: 'create_task', params: { title: 'Prepare quarterly deck' } }];
    const sharedResult = await resolvePendingActionTargets(
      f.orgId,
      f.memberId,
      f.sharedRoomId,
      draft,
      'create a task to prepare quarterly deck',
      sharedAudience,
    );

    assert.equal(sharedResult.actions.length, 0);
    const sharedWarning = sharedResult.warnings.join(' ');
    assert.ok(!sharedWarning.includes(secretA), `hidden project "${secretA}" leaked in shared warning: ${sharedWarning}`);
    assert.ok(!sharedWarning.includes(secretB), `hidden project "${secretB}" leaked in shared warning: ${sharedWarning}`);
    assert.equal(sharedWarning, 'Which project should this task belong to?');

    // End-to-end check on the message actually posted in the shared room (agent-reply.ts:2151).
    const triggerMsgId = randomUUID();
    await f.client.query(
      'INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
      [triggerMsgId, f.orgId, f.sharedRoomId, f.memberId, '@Defty create a task to prepare quarterly deck'],
    );
    await handleAgentReply(
      {
        id: randomUUID(),
        name: 'agent-reply',
        attempts: 0,
        data: {
          orgId: f.orgId,
          spaceId: f.sharedRoomId,
          messageId: triggerMsgId,
          userId: f.memberId,
          content: '@Defty create a task to prepare quarterly deck',
        },
      },
      {
        io: null,
        compileDraft: async () => null,
        runQuery: async () => ({
          text: 'I can create that task for you.',
          pendingActions: [{ action: 'create_task', params: { title: 'Prepare quarterly deck' } }],
          executedActions: [],
          citations: [],
          model: 'test-model',
          tokensIn: 10,
          tokensOut: 10,
          withheld: false,
        } as any),
      },
    );

    const replies = (await f.client.query(
      'SELECT content FROM messages WHERE org_id = $1 AND space_id = $2 AND user_id = $3 ORDER BY created_at DESC LIMIT 1',
      [f.orgId, f.sharedRoomId, f.deftyUserId],
    )).rows;
    assert.equal(replies.length, 1, 'Defty posted a clarification reply in the shared room');
    const posted = String(replies[0].content);
    assert.ok(!posted.includes(secretA), `hidden project "${secretA}" leaked in posted reply: ${posted}`);
    assert.ok(!posted.includes(secretB), `hidden project "${secretB}" leaked in posted reply: ${posted}`);
    assert.ok(posted.includes('Which project should this task belong to?'), `expected plain question, got: ${posted}`);

    // Member's own 1:1 DM with Defty is unchanged: both projects are still listed.
    const dmAudience = await deftyConversationAudience(f.orgId, f.deftyDmId, f.memberId);
    assert.equal(dmAudience.shared, false);
    const dmResult = await resolvePendingActionTargets(
      f.orgId,
      f.memberId,
      f.deftyDmId,
      draft,
      'create a task to prepare quarterly deck',
      dmAudience,
    );
    assert.equal(dmResult.actions.length, 0);
    const dmWarning = dmResult.warnings.join(' ');
    assert.ok(dmWarning.includes(secretA), `DM clarification should still list ${secretA}: ${dmWarning}`);
    assert.ok(dmWarning.includes(secretB), `DM clarification should still list ${secretB}: ${dmWarning}`);
  });
});

test('shared room lists only projects everyone in the room may see even when hidden projects outnumber the 5-item cap', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (f) => {
    const hiddenNames: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const name = `AAA Hidden Project ${i} ${f.runTag}`;
      hiddenNames.push(name);
      await f.addProject(name, `HP${i}`);
    }
    const visibleName = `ZZZ Shared Client Portal ${f.runTag}`;
    await f.addProject(visibleName, 'SCP', { linkedSpaceId: f.guestRoomId });

    const sharedAudience = await deftyConversationAudience(f.orgId, f.sharedRoomId, f.memberId);
    const draft = [{ action: 'create_task', params: { title: 'Audit onboarding copy' } }];
    const sharedResult = await resolvePendingActionTargets(
      f.orgId,
      f.memberId,
      f.sharedRoomId,
      draft,
      'create a task to audit onboarding copy',
      sharedAudience,
    );

    assert.equal(sharedResult.actions.length, 0, 'must still ask instead of silently picking the single guest-visible project');
    const warning = sharedResult.warnings.join(' ');
    assert.ok(warning.includes(visibleName), `shared clarification should list visible project "${visibleName}": ${warning}`);
    for (const hidden of hiddenNames) {
      assert.ok(!warning.includes(hidden), `hidden project "${hidden}" leaked in shared warning: ${warning}`);
    }
  });
});

test('shared room does not complete a partial or omitted project name to a hidden project while DM still resolves it', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (f) => {
    const hiddenOnly = `Secret Acquisition Plan ${f.runTag}`;
    const hiddenId = await f.addProject(hiddenOnly, 'SAP');

    const sharedAudience = await deftyConversationAudience(f.orgId, f.sharedRoomId, f.memberId);
    const dmAudience = await deftyConversationAudience(f.orgId, f.deftyDmId, f.memberId);

    // Omitted project name with only 1 active (hidden) project in the org: must ask plainly, never emit a card naming it.
    const omittedDraft = [{ action: 'create_task', params: { title: 'Review term sheet' } }];
    const sharedOmitted = await resolvePendingActionTargets(f.orgId, f.memberId, f.sharedRoomId, omittedDraft, '', sharedAudience);
    assert.equal(sharedOmitted.actions.length, 0);
    assert.ok(!sharedOmitted.warnings.join(' ').includes(hiddenOnly));
    assert.equal(sharedOmitted.warnings.join(' '), 'Which project should this task belong to?');

    // Partial name matching the hidden project: must not complete to the hidden project in the shared room.
    const partialDraft = [{ action: 'create_task', params: { title: 'Review term sheet', project_name: 'Secret Acquisition' } }];
    const sharedPartial = await resolvePendingActionTargets(f.orgId, f.memberId, f.sharedRoomId, partialDraft, '', sharedAudience);
    assert.equal(sharedPartial.actions.length, 0);
    assert.ok(!sharedPartial.warnings.join(' ').includes(hiddenOnly));

    // In the member's own DM, both omitted and partial still resolve to the member's project.
    const dmOmitted = await resolvePendingActionTargets(f.orgId, f.memberId, f.deftyDmId, omittedDraft, '', dmAudience);
    assert.equal(dmOmitted.actions.length, 1);
    assert.equal(dmOmitted.actions[0]?.params.resolved_project_id, hiddenId);

    const dmPartial = await resolvePendingActionTargets(f.orgId, f.memberId, f.deftyDmId, partialDraft, '', dmAudience);
    assert.equal(dmPartial.actions.length, 1);
    assert.equal(dmPartial.actions[0]?.params.resolved_project_id, hiddenId);
  });
});

test('ambiguous partial project name in a shared room names only projects everyone in the room may see', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (f) => {
    const hiddenAlphaA = `Alpha Secret Ops ${f.runTag}`;
    const hiddenAlphaB = `Alpha Board Plan ${f.runTag}`;
    const visibleAlpha = `Alpha Client Portal ${f.runTag}`;
    await f.addProject(hiddenAlphaA, 'ASO');
    await f.addProject(hiddenAlphaB, 'ABP');
    await f.addProject(visibleAlpha, 'ACP', { linkedSpaceId: f.guestRoomId });

    const sharedAudience = await deftyConversationAudience(f.orgId, f.sharedRoomId, f.memberId);
    const dmAudience = await deftyConversationAudience(f.orgId, f.deftyDmId, f.memberId);

    const alphaDraft = [{ action: 'create_task', params: { title: 'Sync milestone', project_name: 'Alpha' } }];
    const sharedAlpha = await resolvePendingActionTargets(f.orgId, f.memberId, f.sharedRoomId, alphaDraft, '', sharedAudience);
    assert.equal(sharedAlpha.actions.length, 0);
    const sharedWarning = sharedAlpha.warnings.join(' ');
    assert.ok(sharedWarning.includes(visibleAlpha), `visible match "${visibleAlpha}" should be listed: ${sharedWarning}`);
    assert.ok(!sharedWarning.includes(hiddenAlphaA), `hidden match "${hiddenAlphaA}" leaked: ${sharedWarning}`);
    assert.ok(!sharedWarning.includes(hiddenAlphaB), `hidden match "${hiddenAlphaB}" leaked: ${sharedWarning}`);

    // Member's DM still lists all matching projects.
    const dmAlpha = await resolvePendingActionTargets(f.orgId, f.memberId, f.deftyDmId, alphaDraft, '', dmAudience);
    assert.equal(dmAlpha.actions.length, 0);
    const dmWarning = dmAlpha.warnings.join(' ');
    assert.ok(dmWarning.includes(hiddenAlphaA) && dmWarning.includes(hiddenAlphaB) && dmWarning.includes(visibleAlpha));
  });
});

test('a project name that does not match gets one answer in a shared room', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (f) => {
    // The whole answer that is posted in the room, for a task whose project the model wrote like this.
    const answerTo = async (name: string) => {
      const messageId = randomUUID(), content = '@Defty create a task to check the page titles';
      await f.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)', [messageId, f.orgId, f.sharedRoomId, f.memberId, content]);
      await handleAgentReply({ id: randomUUID(), name: 'agent-reply', attempts: 0, data: { orgId: f.orgId, spaceId: f.sharedRoomId, messageId, userId: f.memberId, content } }, {
        io: null,
        compileDraft: async () => null,
        runQuery: async () => ({ text: 'I can create that task for you.', pendingActions: [{ action: 'create_task', params: { title: 'Check the page titles', project_name: name } }],
          executedActions: [], citations: [], model: 'test-model', tokensIn: 1, tokensOut: 1, withheld: false } as any),
      });
      const [reply] = (await f.client.query('SELECT content FROM messages WHERE org_id = $1 AND space_id = $2 AND user_id = $3 ORDER BY created_at DESC, id DESC LIMIT 1', [f.orgId, f.sharedRoomId, f.deftyUserId])).rows;
      const cards = (await f.client.query("SELECT params->>'project_name' AS name FROM agent_actions WHERE org_id = $1", [f.orgId])).rows.map((row) => row.name);
      await f.client.query('DELETE FROM agent_actions WHERE org_id = $1', [f.orgId]);
      return { reply: String(reply?.content), cards };
    };
    // One that everybody there can open, so the workspace is never without a project.
    await f.addProject('Garden house', 'GAR', { linkedSpaceId: f.guestRoomId });
    const nobody = await answerTo('Cedar Nin');
    assert.match(nobody.reply, /could not confidently match the target project/);
    assert.deepEqual(nobody.cards, []);
    // Nearly the name of one, and the beginning of two.
    for (const [name, prefix] of [['Falcon Nine', 'FAL'], ['Birch Website', 'BIW'], ['Birch Shop', 'BIS']] as const) await f.addProject(name, prefix);
    for (const said of ['Falcon Nin', 'Birch']) assert.deepEqual(await answerTo(said), nobody, said);
    await f.client.query('UPDATE projects SET is_deleted = true WHERE org_id = $1 AND prefix <> $2', [f.orgId, 'GAR']);
    for (const said of ['Falcon Nin', 'Birch']) assert.deepEqual(await answerTo(said), nobody, said);
  });
});

test('mixed-script hidden project cannot be exposed by an ASCII-only prefix in a shared room', { skip: !canRun, concurrency: false }, async () => {
  await withFixture(async (f) => {
    const asciiPrefix = `Project${f.runTag}`;
    const mixedHidden = `${asciiPrefix} 秘密`;
    const hiddenId = await f.addProject(mixedHidden, 'MXH');

    const sharedAudience = await deftyConversationAudience(f.orgId, f.sharedRoomId, f.memberId);
    const dmAudience = await deftyConversationAudience(f.orgId, f.deftyDmId, f.memberId);

    // ASCII-only input matches after lossy normalization, but must NOT bypass the
    // audience guard and reveal the non-ASCII suffix in a shared room.
    const asciiDraft = [{ action: 'create_task', params: { title: 'Draft memo', project_name: asciiPrefix } }];
    const sharedAscii = await resolvePendingActionTargets(f.orgId, f.memberId, f.sharedRoomId, asciiDraft, '', sharedAudience);
    assert.equal(sharedAscii.actions.length, 0, 'ASCII-only prefix must not resolve a mixed-script hidden project in a shared room');
    assert.ok(!sharedAscii.warnings.join(' ').includes('秘密'), 'non-ASCII suffix must not appear in shared warning');

    // Exact full name (already spoken by the member) still resolves.
    const exactDraft = [{ action: 'create_task', params: { title: 'Draft memo', project_name: mixedHidden } }];
    const sharedExact = await resolvePendingActionTargets(f.orgId, f.memberId, f.sharedRoomId, exactDraft, '', sharedAudience);
    assert.equal(sharedExact.actions.length, 1);
    assert.equal(sharedExact.actions[0]?.params.resolved_project_id, hiddenId);

    // Member's own DM is unchanged.
    const dmAscii = await resolvePendingActionTargets(f.orgId, f.memberId, f.deftyDmId, asciiDraft, '', dmAudience);
    assert.equal(dmAscii.actions.length, 1);
    assert.equal(dmAscii.actions[0]?.params.resolved_project_id, hiddenId);
  });
});

test('a project named only nearly is asked about, and the project of the room is not taken instead', { skip: !canRun, concurrency: false }, async (t) => {
  await withFixture(async (f) => {
    const birch = `Birch site ${f.runTag}`, acme = 'Acme search';
    const birchId = await f.addProject(birch, 'BIR', { linkedSpaceId: f.sharedRoomId });
    await f.client.query('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), birchId, f.deftyDmId]);
    await f.addProject(acme, 'ACM');
    // The model asks which project, as it is told to; its draft names none.
    const keys = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'OLLAMA_URL'] as const;
    const saved = keys.map((key) => [key, env[key], process.env[key]] as const);
    const set = (values: Record<string, string>) => { Object.assign(env, values); Object.assign(process.env, values); };
    set({ ANTHROPIC_API_KEY: '', OPENAI_API_KEY: 'test', OPENROUTER_API_KEY: '', OLLAMA_URL: '' });
    let drafted: { project_name?: string } = {}, decides = false, question = 'Which project do you mean?', hint: string | undefined;
    // A model that decides takes the project it was given as a hint, or the one of this test.
    const params = () => ({ title: 'Check the page titles', ...(decides && hint ? { project_name: hint } : {}), ...drafted });
    const answer = () => JSON.stringify({ question, draft_actions: [{ action: 'create_task', params: params() }] });
    const model = t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => (hint = String(init?.body).match(/project_name_hint\W+([\w ]+)\\*"/)?.[1], hint = hint === 'null' ? undefined : hint, Response.json({ status: 'completed',
      output: [decides ? { type: 'function_call', name: 'create_task', call_id: 'call_1', arguments: JSON.stringify(params()) }
        : { type: 'message', content: [{ type: 'output_text', text: answer() }] }], usage: { input_tokens: 1, output_tokens: 1 } })));
    const ask = async (spaceId: string, where: string, answers: string | null = null) => {
      const messageId = randomUUID(), content = answers ? `@Defty ${where}` : `@Defty create a task to check the page titles ${where}`;
      // In a room the question is answered in its thread, in a direct message right after it.
      const parentId = spaceId === f.deftyDmId ? null : answers;
      await f.client.query('DELETE FROM agent_actions WHERE org_id = $1', [f.orgId]);
      // Each request stands alone, so it is not read as the answer to the question before.
      if (!answers) await f.client.query('UPDATE messages SET is_deleted = true WHERE org_id = $1', [f.orgId]);
      await f.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id) VALUES ($1, $2, $3, $4, $5, $6)', [messageId, f.orgId, spaceId, f.memberId, content, parentId]);
      await handleAgentReply({ id: randomUUID(), name: 'agent-reply', attempts: 0, data: { orgId: f.orgId, spaceId, messageId, userId: f.memberId, content, parentId } }, {
        io: null,
        runQuery: async () => ({ text: 'Which project do you mean?', pendingActions: [], executedActions: [], citations: [], model: 'test-model', tokensIn: 1, tokensOut: 1, withheld: false } as any),
      });
      const cards = (await f.client.query("SELECT params->>'project_name' AS project FROM agent_actions WHERE org_id = $1 AND action = 'create_task'", [f.orgId])).rows;
      const [reply] = (await f.client.query('SELECT content FROM messages WHERE org_id = $1 AND space_id = $2 AND user_id = $3 ORDER BY created_at DESC LIMIT 1', [f.orgId, spaceId, f.deftyUserId])).rows;
      return { messageId, cards: cards.map((row) => row.project), reply: String(reply?.content) };
    };
    try {
      for (const where of ['in project "AcmeSearch"', 'in project "Acme se"', 'in the Cedar pages project']) {
        for (const room of [f.deftyDmId, f.sharedRoomId]) {
          const { cards, reply } = await ask(room, where);
          assert.deepEqual(cards, [], `${where}: ${reply}`);
          // The question itself, and nothing about a card that could not be made.
          assert.equal(reply, 'Which project do you mean?', where);
          assert.equal(reply.includes(birch), false, `${where}: ${reply}`);
          // The guest in the shared room can't open it.
          if (room === f.sharedRoomId) assert.equal(reply.includes(acme), false, reply);
        }
      }
      // The beginning of a name is enough for whoever can open it. In the shared room it gets the answer of a name nobody has.
      assert.deepEqual((await ask(f.deftyDmId, 'in project "Acme"')).cards, [acme]);
      const [hidden, unknown] = [await ask(f.sharedRoomId, 'in project "Acme"'), await ask(f.sharedRoomId, 'in project "Cedar"')];
      assert.deepEqual([hidden.cards, unknown.cards], [[], []], hidden.reply);
      assert.equal(hidden.reply, unknown.reply);
      // Named in full it is what the asker means, so the project of the room is not taken.
      assert.deepEqual((await ask(f.sharedRoomId, 'in the acme search project')).cards, []);
      // The same when the question is answered in its thread, until a project is named.
      const asking = await ask(f.sharedRoomId, 'in project "AcmeSearch"');
      assert.match(asking.reply, /Which project|Name the project exactly/);
      assert.deepEqual((await ask(f.sharedRoomId, 'the acme one', asking.messageId)).cards, []);
      assert.deepEqual((await ask(f.sharedRoomId, `project "${birch}"`, asking.messageId)).cards, [birch]);
      const again = await ask(f.sharedRoomId, 'in project "AcmeSearch"');
      assert.deepEqual((await ask(f.sharedRoomId, 'in this project', again.messageId)).cards, [birch]);
      // The answer to another question says what to do, so it names one only as a request does.
      question = 'What should this task accomplish?';
      const what = await ask(f.sharedRoomId, 'in project "AcmeSearch"');
      assert.deepEqual((await ask(f.sharedRoomId, 'fix the titles in the new project', what.messageId)).cards, []);
      // A project that is only mentioned in the answer to another question is not where the task goes.
      const design = await f.addProject('Design', 'DES');
      for (question of ['Which Maya do you mean?', 'When is it due?']) {
        const who = await ask(f.deftyDmId, 'in the acme search project');
        assert.deepEqual([who.cards, who.reply], [[], question]);
        decides = true;
        const { cards, reply } = await ask(f.deftyDmId, 'the one in the Design project', who.messageId);
        decides = false;
        assert.deepEqual(cards, [acme], reply);
      }
      // The answer to a question about the project is, however the question is put.
      for (question of ['I could not find that active project. Choose an existing project and I will draft it again.', 'Which project do you mean?']) {
        const which1 = await ask(f.deftyDmId, 'in project "AcmeSearch"');
        assert.deepEqual([which1.cards, which1.reply], [[], question]);
        decides = true;
        assert.deepEqual((await ask(f.deftyDmId, 'in the Design project', which1.messageId)).cards, ['Design'], question);
        decides = false;
      }
      await f.client.query('UPDATE projects SET is_deleted = true WHERE id = $1', [design]);
      const same = await ask(f.sharedRoomId, 'in project "AcmeSearch"');
      assert.deepEqual((await ask(f.sharedRoomId, 'in this same project', same.messageId)).cards, [birch]);
      // An answer names a project even when nobody there can open it, whether the model asks again or leaves the name out.
      for (const [room, before, after] of [[f.sharedRoomId, 'in project "AcmeSearch"', 'in the acme project'], [f.deftyDmId, 'in project "CedarPages"', 'in the cedar project']] as const) {
        for (const leavesOut of [false, true]) {
          const asked = await ask(room, before);
          assert.deepEqual(asked.cards, [], asked.reply);
          decides = leavesOut;
          const { cards, reply } = await ask(room, after, asked.messageId);
          decides = false;
          assert.deepEqual(cards, [], `${after}: ${reply}`);
          if (room === f.sharedRoomId) assert.equal(reply.includes(acme), false, reply);
        }
      }
      // A name that only the draft has is not lost to the project of the room either.
      drafted = { project_name: 'Acme' };
      const open = await ask(f.sharedRoomId, 'for Acme');
      assert.deepEqual(open.cards, [], open.reply);
      drafted = {};
      assert.deepEqual((await ask(f.sharedRoomId, 'the search one', open.messageId)).cards, []);
      // Named in full it is taken, and without a name it is the project of the room.
      assert.deepEqual((await ask(f.deftyDmId, `in project "${acme}"`)).cards, [acme]);
      for (const where of ['', 'here']) assert.deepEqual((await ask(f.deftyDmId, where)).cards, [birch], where);
      // "In the project" names none, also when one begins with "The".
      await f.addProject('The Garden', 'GAR');
      assert.deepEqual((await ask(f.deftyDmId, 'in the project brief')).cards, [birch]);
      assert.deepEqual((await ask(f.deftyDmId, 'in project "The Garden"')).cards, ['The Garden']);
      // Two that begin with it change nothing for a room that can open neither.
      await f.addProject('Acme shop', 'ACS');
      // Asked which of several, the answer names the one that is meant, in full or in short.
      for (const [said, name] of [['in the Acme shop project', 'Acme shop'], ['in the acme search project', acme], ['in this project', birch], ['the shop one', 'Acme shop']] as const) {
        decides = true;
        drafted = { project_name: 'Acme' };
        const several = await ask(f.deftyDmId, 'in project "Acme"');
        assert.deepEqual(several.cards, []);
        assert.match(several.reply, /I found several possible projects: Acme search, Acme shop\. Which one should I use\?$/);
        // In full it is the hint the model follows; in short the model reads it from the answer.
        drafted = said === 'the shop one' ? { project_name: name } : {};
        const { cards, reply } = await ask(f.deftyDmId, said, several.messageId);
        assert.deepEqual(cards, [name], `${said}: ${reply}`);
        decides = false;
      }
      // A short answer is enough where both can be opened.
      drafted = { project_name: 'Acme' };
      const which = await ask(f.deftyDmId, 'for Acme');
      assert.deepEqual(which.cards, [], which.reply);
      drafted = { project_name: acme };
      decides = true;
      const short = await ask(f.deftyDmId, 'the search one', which.messageId);
      assert.deepEqual(short.cards, [acme], short.reply);
      // A name that nobody said is still asked about, also one that only has the same letters in it.
      for (const name of [birch, 'Acmeville']) {
        if (name !== birch) await f.addProject(name, 'ACV');
        drafted = { project_name: 'Acme' };
        decides = false;
        const before = await ask(f.deftyDmId, 'for Acme');
        drafted = { project_name: name };
        decides = true;
        const other = await ask(f.deftyDmId, 'the other one', before.messageId);
        assert.deepEqual(other.cards, [], other.reply);
      }
      // Where a guest can't open it, a short answer gets the reply of a name nobody has.
      const replies = [];
      for (const [name, word] of [[acme, 'search'], ['Acme garden', 'garden']] as const) {
        drafted = { project_name: 'Acme' };
        decides = false;
        const before = await ask(f.sharedRoomId, 'for Acme');
        drafted = { project_name: name };
        decides = true;
        const { cards, reply } = await ask(f.sharedRoomId, `the ${word} one`, before.messageId);
        assert.deepEqual(cards, [], reply);
        replies.push(reply);
      }
      assert.equal(replies[0], replies[1]);
      drafted = {};
      decides = false;
      const [two, none] = [await ask(f.sharedRoomId, 'in the acme project'), await ask(f.sharedRoomId, 'in the cedar project')];
      assert.deepEqual([two.cards, two.reply], [none.cards, none.reply]);
      // A name said in full is not taken for a longer one that everybody there can open.
      await f.addProject('Cedar shop', 'CES', { linkedSpaceId: f.sharedRoomId });
      assert.deepEqual((await ask(f.sharedRoomId, 'in project "Cedar"')).cards, ['Cedar shop']);
      await f.addProject('Cedar', 'CED');
      assert.deepEqual((await ask(f.sharedRoomId, 'in project "Cedar"')).cards, []);
    } finally {
      model.mock.restore();
      for (const [key, was, before] of saved) {
        Object.assign(env, { [key]: was });
        if (before === undefined) delete process.env[key]; else process.env[key] = before;
      }
    }
  });
});
