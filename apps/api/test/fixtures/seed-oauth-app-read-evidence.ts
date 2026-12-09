// Evidence fixture for the default App read of assistants connected by
// sign-in link (#757, scripts/oauth-app-read-browser-evidence.mjs). Made-up
// company and people only, in a disposable CI database: "Harbor Lane
// Studio", its owner Ines Ward, and its Contacts App (closed to Defty and
// agent employees) holding three made-up contacts.
// Writes the ids and the shared password to DEFT_OAUTH_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { onboardingState, orgMembers, orgs } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { createModuleRecord, humanModuleActor, installBundledModule, updateModuleInstallation } from '../../src/lib/module-service.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_OAUTH_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_OAUTH_EVIDENCE_FIXTURE is required');

let exitCode = 0;
try {
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const password = 'oauth-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);
  const ines = { id: randomUUID(), name: 'Ines Ward', email: `ines.ward-${tag}@example.test` };

  await db.insert(orgs).values({ id: orgId, name: 'Harbor Lane Studio', slug: `harbor-lane-${tag}`, settings: { onboarding_completed: true } });
  await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, password_hash, email_verified)
    VALUES (${ines.id}, ${ines.email}, ${ines.name}, 'human', false, ${hash}, true)`);
  await db.insert(orgMembers).values({ org_id: orgId, user_id: ines.id, role: 'owner' });
  await db.insert(onboardingState).values({ user_id: ines.id, completed: true });

  const owner = humanModuleActor({ orgId, userId: ines.id, role: 'owner' });
  const installation = await installBundledModule(owner, 'contacts');
  // Closed to Defty and agent employees; a person's own assistant reads it as that person.
  await updateModuleInstallation(owner, 'contacts', { agent_access: 'none' });
  const contacts = [];
  for (const name of ['Mara Quill', 'Otto Vale', 'Juno Park']) {
    const created = await createModuleRecord(owner, {
      module_id: 'com.deft.contacts',
      collection_key: 'contacts',
      data: { name },
      relations: {},
      expected_manifest_digest: installation.manifest_digest,
      idempotency_key: `seed-${name.replace(/\s+/g, '-').toLowerCase()}-${tag}`,
    });
    contacts.push({ id: created.record!.id, name });
  }

  await writeFile(output, JSON.stringify({ orgId, password, ines, contacts }, null, 2));
  console.log('Synthetic OAuth App read evidence fixture saved; no real workspace used.');
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await closeDb().catch(() => undefined);
}
process.exit(exitCode);
