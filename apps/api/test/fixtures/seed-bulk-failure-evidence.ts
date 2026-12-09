import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { onboardingState, orgMembers, orgs, users } from '@deft/db/schema';
import { executeActionDirect } from '../../src/lib/agent-actions.js';
import { db, closeDb } from '../../src/lib/db.js';
import { MODULE_MCP_WRITE_TOOLS } from '../../src/lib/mcp-tools/modules.js';
import { humanModuleActor, installModuleFromManifest, updateModuleInstallation } from '../../src/lib/module-service.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of #735: two bulk imports
// waiting in a person's Inbox. Defty's 3-row import stops at row 2 (a test
// trigger fails that row's insert); an agent employee's 2-row import is
// refused before it starts because the employee has used up today's actions.
// Every person, App and record here is invented. Runs only against a
// disposable test database.
//
// `--reset-budget` gives the agent employee its daily actions back (a new
// day), for the second half of the journey.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_BULK_FAILURE_FIXTURE_PATH;
if (!output) throw new Error('DEFT_BULK_FAILURE_FIXTURE_PATH is required');

try {
  if (process.argv.includes('--reset-budget') || process.argv.includes('--use-up-budget')) {
    // Run from the browser script at the moment it matters: the API's daily
    // reset job clears the count when the server starts.
    const fixture = JSON.parse(await readFile(output, 'utf8')) as { employeeId: string };
    if (process.argv.includes('--use-up-budget')) {
      await db.execute(sql`UPDATE agent_employees SET daily_action_count = max_daily_actions WHERE id = ${fixture.employeeId}`);
      console.log("The agent employee has used up today's actions.");
    } else {
      await db.execute(sql`UPDATE agent_employees SET daily_action_count = 0 WHERE id = ${fixture.employeeId}`);
      console.log('The agent employee has its daily actions back.');
    }
  } else {
    const orgId = randomUUID();
    const ownerId = randomUUID();
    const agentUserId = randomUUID();
    const employeeId = randomUUID();
    const slug = 'equipment-register';
    const password = 'bulk-failure-evidence-only';
    const passwordHash = await bcrypt.hash(password, 10);

    await db.insert(orgs).values({ id: orgId, name: 'Harbour Works', slug: `harbour-works-${orgId}`, timezone: 'UTC' });
    await db.insert(users).values([
      { id: ownerId, name: 'Asha Verma', email: `asha-${ownerId}@example.test`, kind: 'human' as const, password_hash: passwordHash, email_verified: true },
      { id: agentUserId, name: 'Scout Agent', email: `scout-${agentUserId}@example.test`, kind: 'agent' as const, is_agent: true, agent_employee_id: employeeId },
    ]);
    await db.insert(orgMembers).values([
      { org_id: orgId, user_id: ownerId, role: 'owner' as const },
      { org_id: orgId, user_id: agentUserId, role: 'member' as const },
    ]);
    await db.insert(onboardingState).values({ user_id: ownerId, completed: true });
    await db.execute(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level, created_by)
      VALUES (${employeeId}, ${orgId}, ${agentUserId}, 'Scout Agent', ${`scout-${employeeId}`}, 'custom', 'Made-up agent for the evidence run.', 'autonomous', ${ownerId})`);

    const owner = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
    const installation = await installModuleFromManifest(owner, {
      schema_version: '1',
      id: 'test.evidence.equipment-register',
      slug,
      version: '1.0.0',
      name: 'Equipment register',
      collections: [{
        key: 'assets',
        name: 'Assets',
        singular_name: 'Asset',
        fields: [
          { key: 'serial', label: 'Serial', type: 'text', required: true },
          { key: 'item', label: 'Item', type: 'text' },
        ],
        search: { title_field: 'serial', fields: ['serial', 'item'] },
        views: [{ key: 'all', name: 'All assets', type: 'table', fields: ['serial', 'item'] }],
      }],
    }, { source: 'sideloaded' });
    // Open to Defty and agents, so their imports can be proposed at all.
    await updateModuleInstallation(owner, slug, { agent_access: 'write' });

    // A test trigger fails row 2's insert (serial EQ-3102), so Defty's batch stops part-way.
    await db.execute(sql.raw(`CREATE FUNCTION evidence_fail_row_fn() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.org_id = '${orgId}' AND NEW.data->>'serial' = 'EQ-3102' THEN
          RAISE EXCEPTION 'forced row failure for the evidence run';
        END IF;
        RETURN NEW;
      END;
    $$`));
    await db.execute(sql.raw('CREATE TRIGGER evidence_fail_row AFTER INSERT ON module_records FOR EACH ROW EXECUTE FUNCTION evidence_fail_row_fn()'));

    const batch = (key: string, rows: Array<{ serial: string; item: string }>) => ({
      module_id: installation.module_id,
      collection_key: 'assets',
      expected_manifest_digest: installation.manifest_digest,
      rows: rows.map((data) => ({ data })),
      idempotency_key: key,
    });
    const deftyRows = [
      { serial: 'EQ-3101', item: 'Mooring line' },
      { serial: 'EQ-3102', item: 'Fender set' },
      { serial: 'EQ-3103', item: 'Deck lamp' },
    ];
    const agentRows = [
      { serial: 'EQ-3201', item: 'Life ring' },
      { serial: 'EQ-3202', item: 'Signal flag kit' },
    ];
    // Defty's import, proposed in Asha's name, waiting for her approval.
    const defty = await executeActionDirect('module_record_bulk_create', batch('evidence-defty-import', deftyRows), orgId, ownerId, null, 'full', { source: 'defty_capture' });
    if (!defty.requiresApproval || !defty.actionId) throw new Error(`Defty's import was not queued for approval: ${JSON.stringify(defty).slice(0, 400)}`);
    // The agent employee's import, then its daily actions are used up.
    const proposed = await MODULE_MCP_WRITE_TOOLS.module_record_bulk_create!(
      { ...batch('evidence-agent-import', agentRows), caller_employee_slug: `scout-${employeeId}` },
      { org_id: orgId, employee_id: employeeId, employee_slug: `scout-${employeeId}`, trust_level: 'autonomous', scopes: ['write:modules'] },
    );
    if (proposed.isError) throw new Error(`The agent's import was not proposed: ${proposed.content[0]?.text}`);
    const agentActionId = JSON.parse(proposed.content[0]!.text).approval_id as string;
    await db.execute(sql`UPDATE agent_employees SET daily_action_count = max_daily_actions WHERE id = ${employeeId}`);

    await writeFile(output, JSON.stringify({
      orgId,
      password,
      person: { id: ownerId, name: 'Asha Verma', email: `asha-${ownerId}@example.test` },
      agentName: 'Scout Agent',
      employeeId,
      slug,
      collectionKey: 'assets',
      appName: 'Equipment register',
      deftyActionId: defty.actionId,
      agentActionId,
      deftyRows,
      agentRows,
    }, null, 2));
    console.log('Synthetic bulk-failure evidence fixture saved; no real workspace used.');
  }
} finally {
  await closeDb();
}
