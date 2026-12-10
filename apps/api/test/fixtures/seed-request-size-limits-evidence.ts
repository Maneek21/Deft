import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import {
  agentEmployees,
  agentWebhooks,
  onboardingState,
  orgMembers,
  orgs,
  spaceMembers,
  spaces,
  users,
} from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { encrypt } from '../../src/lib/encryption.js';
import { MAX_ATTACHMENT_BYTES } from '../../src/lib/attachment-processor.js';
import { HMAC_ONLY_SECRET_HASH } from '../../src/routes/agent-webhooks.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) {
  throw new Error('Evidence fixtures require an explicitly disposable test database');
}

const fixturePath = process.env.DEFT_SIZE_LIMITS_FIXTURE_PATH;
const filesDir = process.env.DEFT_SIZE_LIMITS_FILES_DIR;
if (!fixturePath || !filesDir) {
  throw new Error('DEFT_SIZE_LIMITS_FIXTURE_PATH and DEFT_SIZE_LIMITS_FILES_DIR are required');
}

const PASSWORD = 'size-limits-evidence-demo-only';
const ONE_MIB = 1024 * 1024;
const OVERSIZED_UPLOAD_BYTES = MAX_ATTACHMENT_BYTES + ONE_MIB + 1;

try {
  await mkdir(filesDir, { recursive: true });

  const orgId = randomUUID();
  const userId = randomUUID();
  const agentUserId = randomUUID();
  const employeeId = randomUUID();
  const spaceId = randomUUID();
  const webhookId = randomUUID();
  const webhookSlug = `size-limit-ev-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const webhookHmacKey = `hmac-${randomUUID().replace(/-/g, '')}`;

  const email = 'clara@harbor-studio.example';
  const passwordHash = await bcrypt.hash(PASSWORD, 10);

  await db.insert(orgs).values({
    id: orgId,
    name: 'Harbor Studio',
    slug: `harbor-studio-${orgId.slice(0, 8)}`,
  });

  await db.insert(users).values([
    {
      id: userId,
      name: 'Clara Sato',
      email,
      password_hash: passwordHash,
      email_verified: true,
    },
    {
      id: agentUserId,
      name: 'Relay Bot',
      email: `${agentUserId}@agents.harbor-studio.example`,
      kind: 'agent',
      is_agent: true,
    },
  ]);

  await db.insert(orgMembers).values([
    { id: randomUUID(), org_id: orgId, user_id: userId, role: 'owner' },
    { id: randomUUID(), org_id: orgId, user_id: agentUserId, role: 'member' },
  ]);

  await db.insert(onboardingState).values({
    user_id: userId,
    completed: true,
  }).onConflictDoNothing();

  await db.insert(spaces).values({
    id: spaceId,
    org_id: orgId,
    name: 'release-uploads',
    slug: `release-uploads-${spaceId.slice(0, 8)}`,
    type: 'public',
    created_by: userId,
  });

  await db.insert(spaceMembers).values({
    id: randomUUID(),
    space_id: spaceId,
    user_id: userId,
  });

  await db.insert(agentEmployees).values({
    id: employeeId,
    org_id: orgId,
    user_id: agentUserId,
    slug: `relay-bot-${employeeId.slice(0, 8)}`,
    name: 'Relay Bot',
    system_prompt: 'Synthetic webhook relay for request size limit evidence.',
    is_byoa: true,
    trust_level: 'standard',
    created_by: userId,
    role: 'project_manager',
  });

  await db.insert(agentWebhooks).values({
    id: webhookId,
    org_id: orgId,
    agent_employee_id: employeeId,
    slug: webhookSlug,
    secret_hash: HMAC_ONLY_SECRET_HASH,
    hmac_key_encrypted: encrypt(webhookHmacKey),
    label: 'Release Webhook',
    enabled: true,
    created_by: userId,
  });

  // Synthetic normal attachment (well under 50 MiB).
  const smallUploadPath = path.join(filesDir, 'release-summary.txt');
  await writeFile(
    smallUploadPath,
    'Harbor Studio synthetic release summary.\nAll normal file attachments under 50 MB upload cleanly.\n',
    'utf8',
  );

  // Synthetic oversized attachment: 51 MiB + 1 byte (just over MAX_ATTACHMENT_BYTES + 1 MiB bodyLimit).
  const oversizedUploadPath = path.join(filesDir, 'oversized-upload.png');
  const oversizedBuf = Buffer.alloc(OVERSIZED_UPLOAD_BYTES, 0x20);
  const pngMagic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < pngMagic.length; i++) oversizedBuf[i] = pngMagic[i]!;
  await writeFile(oversizedUploadPath, oversizedBuf);

  await writeFile(
    fixturePath,
    JSON.stringify(
      {
        orgId,
        orgName: 'Harbor Studio',
        spaceId,
        spaceName: 'release-uploads',
        user: { id: userId, name: 'Clara Sato', email },
        password: PASSWORD,
        webhook: {
          id: webhookId,
          slug: webhookSlug,
          hmacKey: webhookHmacKey,
        },
        files: {
          smallUploadPath,
          smallUploadName: 'release-summary.txt',
          oversizedUploadPath,
          oversizedUploadBytes: OVERSIZED_UPLOAD_BYTES,
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  console.log('Synthetic request-size-limits evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
