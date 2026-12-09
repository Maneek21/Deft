// Evidence fixture for the script channel alert demo
// (scripts/script-channel-alert-evidence.mjs). Made-up company and people
// only, in a disposable CI database: "Larkspur Freight", its owner Nadia
// Brook, public channels #deploys and #general (one message from Nadia), and a private channel #payroll-review
// that only Nadia is in. The AI employee is made later, over the API, the
// way the create screen makes it.
// Writes the ids and the shared password to DEFT_ALERT_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { messages, onboardingState, orgMembers, orgs, spaceMembers, spaces } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_ALERT_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_ALERT_EVIDENCE_FIXTURE is required');

let exitCode = 0;
try {
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const password = 'script-alert-demo-only';
  const owner = { id: randomUUID(), name: 'Nadia Brook', email: `nadia.brook-${tag}@example.test` };

  await db.insert(orgs).values({ id: orgId, name: 'Larkspur Freight', slug: `larkspur-${tag}`, settings: { onboarding_completed: true } });
  await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, password_hash, email_verified)
    VALUES (${owner.id}, ${owner.email}, ${owner.name}, 'human', false, ${await bcrypt.hash(password, 10)}, true)`);
  await db.insert(orgMembers).values({ org_id: orgId, user_id: owner.id, role: 'owner' });
  await db.insert(onboardingState).values({ user_id: owner.id, completed: true });

  const deploysId = randomUUID();
  const privateId = randomUUID();
  const generalId = randomUUID();
  await db.insert(spaces).values([
    { id: generalId, org_id: orgId, name: 'general', type: 'public', created_by: owner.id },
    { id: deploysId, org_id: orgId, name: 'deploys', type: 'public', created_by: owner.id },
    { id: privateId, org_id: orgId, name: 'payroll-review', type: 'private', created_by: owner.id },
  ]);
  await db.insert(spaceMembers).values([
    { space_id: deploysId, user_id: owner.id },
    { space_id: privateId, user_id: owner.id },
    { space_id: generalId, user_id: owner.id },
  ]);
  await db.insert(messages).values({ org_id: orgId, space_id: generalId, user_id: owner.id, content: 'Payroll run moves to Friday this week.' });

  await writeFile(output, JSON.stringify({ orgId, password, owner, deploysId, privateId }, null, 2));
  console.log('Synthetic script channel alert fixture saved; no real workspace used.');
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await closeDb().catch(() => undefined);
}
process.exit(exitCode);
