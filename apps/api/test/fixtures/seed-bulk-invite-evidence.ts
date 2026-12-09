import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import {
  onboardingState,
  orgMembers,
  orgs,
  spaceMembers,
  spaces,
  users,
} from '@deft/db/schema';
import { userTwoStep } from '@deft/db/two-step';
import { closeDb, db } from '../../src/lib/db.js';
import { encrypt } from '../../src/lib/encryption.js';
import { generateTwoStepSecret } from '../../src/lib/two-step.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) {
  throw new Error('Evidence fixtures require an explicitly disposable test database');
}

const fixturePath = process.env.DEFT_BULK_INVITE_FIXTURE_PATH;
if (!fixturePath) {
  throw new Error('DEFT_BULK_INVITE_FIXTURE_PATH is required');
}

const PASSWORD = 'bulk-invite-evidence-demo-only';

try {
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const memberId = randomUUID();
  const spaceId = randomUUID();

  const ownerEmail = 'clara@northstar.example';
  const memberEmail = 'ben@northstar.example';
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  const ownerTotpSecret = generateTwoStepSecret();

  await db.insert(orgs).values({
    id: orgId,
    name: 'Northstar Studio',
    slug: `northstar-studio-${orgId.slice(0, 8)}`,
  });

  await db.insert(users).values([
    {
      id: ownerId,
      name: 'Clara Sato',
      email: ownerEmail,
      password_hash: passwordHash,
      email_verified: true,
    },
    {
      id: memberId,
      name: 'Ben Patel',
      email: memberEmail,
      password_hash: passwordHash,
      email_verified: true,
    },
  ]);

  await db.insert(orgMembers).values([
    { id: randomUUID(), org_id: orgId, user_id: ownerId, role: 'owner' },
    { id: randomUUID(), org_id: orgId, user_id: memberId, role: 'member' },
  ]);

  await db.insert(userTwoStep).values({
    user_id: ownerId,
    secret_encrypted: encrypt(ownerTotpSecret),
    confirmed_at: new Date(Date.now() - 120_000),
    last_used_step: 0,
    failed_attempts: 0,
  });

  await db.insert(onboardingState).values([
    { user_id: ownerId, completed: true },
    { user_id: memberId, completed: true },
  ]).onConflictDoNothing();

  await db.insert(spaces).values({
    id: spaceId,
    org_id: orgId,
    name: 'general',
    slug: `general-${spaceId.slice(0, 8)}`,
    type: 'public',
    is_default: true,
    created_by: ownerId,
  });

  await db.insert(spaceMembers).values([
    { id: randomUUID(), space_id: spaceId, user_id: ownerId, role: 'admin' },
    { id: randomUUID(), space_id: spaceId, user_id: memberId, role: 'member' },
  ]);

  const fixture = {
    orgId,
    spaceId,
    password: PASSWORD,
    owner: {
      id: ownerId,
      name: 'Clara Sato',
      email: ownerEmail,
      totpSecret: ownerTotpSecret,
    },
    member: {
      id: memberId,
      name: 'Ben Patel',
      email: memberEmail,
    },
    seatLimit: 4,
    seatsInUseInitial: 2,
  };

  await writeFile(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
  console.log('Synthetic bulk-invite evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
