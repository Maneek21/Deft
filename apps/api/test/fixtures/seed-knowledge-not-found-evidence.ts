import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { onboardingState, orgs, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { setupDrivesFixture } from './drives-fixture.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) {
  throw new Error('Evidence fixtures require an explicitly disposable test database');
}

const fixturePath = process.env.DEFT_KNF_FIXTURE_PATH;
if (!fixturePath) {
  throw new Error('DEFT_KNF_FIXTURE_PATH is required');
}

const PASSWORD = 'knf-evidence-demo-only';

let fx: Awaited<ReturnType<typeof setupDrivesFixture>> | null = null;
try {
  fx = await setupDrivesFixture('knf-evidence');
  const passwordHash = await bcrypt.hash(PASSWORD, 10);

  await db.update(orgs)
    .set({ name: 'Cedar Studio', slug: 'cedar-studio', settings: { onboarding_completed: true } })
    .where(eq(orgs.id, fx.orgId));

  const claraEmail = 'clara@cedar-studio.example';
  await db.update(users)
    .set({ name: 'Clara Vega', email: claraEmail, password_hash: passwordHash, email_verified: true })
    .where(eq(users.id, fx.people.owner));

  await db.insert(onboardingState).values([
    { user_id: fx.people.owner, completed: true },
  ]).onConflictDoNothing();

  await writeFile(
    fixturePath,
    JSON.stringify(
      {
        orgId: fx.orgId,
        password: PASSWORD,
        claraEmail,
      },
      null,
      2,
    ),
  );
  console.log('Synthetic Knowledge evidence fixture saved; no real workspace used.');
} finally {
  if (fx) await fx.client.end();
  await closeDb();
}
