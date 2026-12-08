import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) {
  throw new Error('Evidence fixtures require an explicitly disposable test database');
}

const fixturePath = process.env.DEFT_WEB_APP_INSTALL_FIXTURE_PATH;
if (!fixturePath) {
  throw new Error('DEFT_WEB_APP_INSTALL_FIXTURE_PATH is required');
}

const PASSWORD = 'web-app-install-evidence-demo-only';

try {
  const orgId = randomUUID();
  const userId = randomUUID();
  const spaceId = randomUUID();
  const email = 'hannah@pinecrest-labs.example';
  const passwordHash = await bcrypt.hash(PASSWORD, 10);

  await db.insert(orgs).values({
    id: orgId,
    name: 'Pinecrest Labs',
    slug: `pinecrest-labs-${orgId.slice(0, 8)}`,
    settings: { onboarding_completed: true },
  });

  await db.insert(users).values({
    id: userId,
    name: 'Hannah Morales',
    email,
    password_hash: passwordHash,
    email_verified: true,
    kind: 'human',
  });

  await db.insert(orgMembers).values({
    org_id: orgId,
    user_id: userId,
    role: 'owner',
    is_active: true,
  });

  await db.insert(onboardingState).values({
    user_id: userId,
    completed: true,
  });

  await db.insert(spaces).values({
    id: spaceId,
    org_id: orgId,
    name: 'General',
    type: 'public',
    created_by: userId,
  });

  await db.insert(spaceMembers).values({
    space_id: spaceId,
    user_id: userId,
  });

  await writeFile(
    fixturePath,
    JSON.stringify(
      {
        orgId,
        userId,
        spaceId,
        email,
        password: PASSWORD,
      },
      null,
      2,
    ),
  );
  console.log('Synthetic web-app-install evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
