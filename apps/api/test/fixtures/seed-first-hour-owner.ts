import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { users } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

const target = safeTestDatabaseUrl();
if (process.env.GITHUB_ACTIONS !== 'true' || !target || new URL(target).hostname !== 'localhost'
  || new URL(target).pathname !== '/deft_first_hour_test') {
  throw new Error('The first-hour fixture requires its disposable GitHub Actions database');
}

const password = process.env.DEFT_FIRST_HOUR_PASSWORD;
if (!password) throw new Error('Missing the temporary test password');

try {
  const passwordHash = await bcrypt.hash(password, 10);
  await db.insert(users).values({
    id: randomUUID(), name: 'Ines Okafor', email: 'ines.okafor@example.test', kind: 'human',
    password_hash: passwordHash, email_verified: true,
  }).onConflictDoUpdate({
    target: users.email,
    set: { email_verified: true, password_hash: passwordHash },
  });
} finally {
  await closeDb();
}
