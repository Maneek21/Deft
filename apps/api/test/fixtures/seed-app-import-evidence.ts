// Evidence fixture for the App import approval wording (#753,
// scripts/app-import-browser-evidence.mjs). Made-up company and people only,
// in a disposable CI database: "Harbor Lane Studio", its owner Ines Ward, and
// its AI employee "Ledger", which proposes importing 12 made-up contacts into
// the Contacts App through its own App tool (the real proposal path, held
// for Ines's approval).
// Writes the ids and the shared password to DEFT_APP_IMPORT_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { onboardingState, orgMembers, orgs } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { humanModuleActor, installBundledModule, updateModuleInstallation } from '../../src/lib/module-service.js';
import { MODULE_MCP_WRITE_TOOLS } from '../../src/lib/mcp-tools/modules.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_APP_IMPORT_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_APP_IMPORT_EVIDENCE_FIXTURE is required');

const CONTACTS = [
  'Mara Quill', 'Otto Vale', 'Juno Park', 'Ada Vale', 'Rafe Morrow', 'Lena Brook',
  'Theo Marsh', 'Iris Holt', 'Cyrus Lane', 'Wren Ashby', 'Nadia Frost', 'Pim Okoro',
];

let exitCode = 0;
try {
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const password = 'app-import-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);
  const ines = { id: randomUUID(), name: 'Ines Ward', email: `ines.ward-${tag}@example.test` };

  await db.insert(orgs).values({ id: orgId, name: 'Harbor Lane Studio', slug: `harbor-lane-${tag}`, settings: { onboarding_completed: true } });
  await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, password_hash, email_verified)
    VALUES (${ines.id}, ${ines.email}, ${ines.name}, 'human', false, ${hash}, true)`);
  await db.insert(orgMembers).values({ org_id: orgId, user_id: ines.id, role: 'owner' });
  await db.insert(onboardingState).values({ user_id: ines.id, completed: true });

  const ledger = { id: randomUUID(), userId: randomUUID(), name: 'Ledger', slug: `ledger-${tag}` };
  await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, email_verified)
    VALUES (${ledger.userId}, ${`ledger-${tag}@agents.example.test`}, ${ledger.name}, 'agent', true, true)`);
  await db.insert(orgMembers).values({ org_id: orgId, user_id: ledger.userId, role: 'member' });
  await db.execute(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, trust_level,
      max_daily_actions, daily_action_count, is_byoa, is_active, created_by)
    VALUES (${ledger.id}, ${orgId}, ${ledger.userId}, ${ledger.name}, ${ledger.slug}, 'custom', 'Made-up agent.', 'standard',
      50, 0, true, true, ${ines.id})`);

  const owner = humanModuleActor({ orgId, userId: ines.id, role: 'owner' });
  const installation = await installBundledModule(owner, 'contacts');
  await updateModuleInstallation(owner, 'contacts', { agent_access: 'write' });

  const proposed = await MODULE_MCP_WRITE_TOOLS.module_record_bulk_create!({
    caller_employee_slug: ledger.slug,
    module_id: 'com.deft.contacts',
    collection_key: 'contacts',
    expected_manifest_digest: installation.manifest_digest,
    idempotency_key: `harbor-leads-${tag}`,
    rows: CONTACTS.map((name) => ({ data: { name } })),
  }, {
    org_id: orgId,
    employee_id: ledger.id,
    employee_slug: ledger.slug,
    trust_level: 'standard',
  });
  const proposedText = proposed.content.map((c) => c.text).join('');
  if (proposed.isError) throw new Error(`the import proposal failed: ${proposedText}`);
  const pending = await db.execute(sql`SELECT id FROM agent_actions
    WHERE org_id = ${orgId} AND action = 'module_record_bulk_create' AND approval_status = 'pending'`);
  const actionId = ((pending as any).rows ?? [])[0]?.id as string | undefined;
  if (!actionId) throw new Error(`no pending import approval was stored: ${proposedText}`);

  await writeFile(output, JSON.stringify({ orgId, password, ines, ledger, actionId, contacts: CONTACTS }, null, 2));
  console.log('Synthetic App import evidence fixture saved; no real workspace used.');
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await closeDb().catch(() => undefined);
}
process.exit(exitCode);
