// Evidence fixture for space Knowledge pages (#734,
// scripts/space-page-browser-evidence.mjs). Made-up company and people only,
// in a disposable CI database: "Tidewell Studio", its owner Cora Lind (who
// made the private space "Harbor Planning" and can remove its members), and
// two members of that space, Ana Reyes and Ben Okafor.
// Writes the ids and the shared password to DEFT_SPACE_EVIDENCE_FIXTURE.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { onboardingState, orgMembers, orgs, spaceMembers, spaces } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_SPACE_EVIDENCE_FIXTURE;
if (!output) throw new Error('DEFT_SPACE_EVIDENCE_FIXTURE is required');

let exitCode = 0;
try {
  const orgId = randomUUID();
  const tag = orgId.slice(0, 8);
  const password = 'space-evidence-demo-only';
  const hash = await bcrypt.hash(password, 10);
  const person = (name: string, role: 'owner' | 'member') => ({
    id: randomUUID(), name, role,
    email: `${name.toLowerCase().replace(/\s+/g, '.')}-${tag}@example.test`,
  });
  const cora = person('Cora Lind', 'owner');
  const ana = person('Ana Reyes', 'member');
  const ben = person('Ben Okafor', 'member');

  await db.insert(orgs).values({ id: orgId, name: 'Tidewell Studio', slug: `tidewell-${tag}`, settings: { onboarding_completed: true } });
  for (const p of [cora, ana, ben]) {
    await db.execute(sql`INSERT INTO users (id, email, name, kind, is_agent, password_hash, email_verified)
      VALUES (${p.id}, ${p.email}, ${p.name}, 'human', false, ${hash}, true)`);
    await db.insert(orgMembers).values({ org_id: orgId, user_id: p.id, role: p.role });
    await db.insert(onboardingState).values({ user_id: p.id, completed: true });
  }

  const space = { id: randomUUID(), name: 'Harbor Planning' };
  await db.insert(spaces).values({ id: space.id, org_id: orgId, name: space.name, type: 'private', created_by: cora.id,
    description: 'Dock schedules and berth plans' });
  for (const p of [cora, ana, ben]) await db.insert(spaceMembers).values({ space_id: space.id, user_id: p.id });

  await writeFile(output, JSON.stringify({ orgId, password, cora, ana, ben, space }, null, 2));
  console.log('Synthetic space page evidence fixture saved; no real workspace used.');
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await closeDb().catch(() => undefined);
}
process.exit(exitCode);
