/**
 * Evidence fixture for "no phone alert for a message already read on your computer" (PR #781).
 * A made-up workspace, Northwind Studio: Omar (owner, never signs in), Ana (writes), Ben (receives the alerts), Cleo (another member).
 * Rooms: #design and #ops (public), and a direct message between Ana and Ben.
 * Writes ids and a CI-only password to READ_IN_CHAT_FIXTURE_PATH (outside the evidence folder). No real workspace is touched.
 */
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { closeDb, db } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.READ_IN_CHAT_FIXTURE_PATH;
if (!output) throw new Error('READ_IN_CHAT_FIXTURE_PATH is required');

const password = 'northwind-evidence-only';
try {
  const orgId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'Northwind Studio', slug: `northwind-${orgId.slice(0, 8)}`, settings: { onboarding_completed: true } });
  const hash = await bcrypt.hash(password, 10);
  const people = {
    omar: { name: 'Omar Diaz', role: 'owner' },
    ana: { name: 'Ana Ruiz', role: 'member' },
    ben: { name: 'Ben Okafor', role: 'member' },
    cleo: { name: 'Cleo Park', role: 'member' },
  } as const;
  const ids: Record<keyof typeof people, string> = { omar: '', ana: '', ben: '', cleo: '' };
  for (const [key, person] of Object.entries(people) as Array<[keyof typeof people, (typeof people)[keyof typeof people]]>) {
    const id = randomUUID();
    ids[key] = id;
    await db.insert(users).values({
      id, email: `${key}@northwind.example.test`, name: person.name, kind: 'human', is_agent: false,
      password_hash: hash, email_verified: true, timezone: 'UTC',
    });
    await db.insert(orgMembers).values({ id: randomUUID(), org_id: orgId, user_id: id, role: person.role, is_active: true });
    await db.insert(onboardingState).values({ user_id: id, completed: true });
  }
  const room = async (name: string, type: string, members: string[]) => {
    const id = randomUUID();
    await db.insert(spaces).values({ id, org_id: orgId, name, type, created_by: ids.omar });
    for (const user of members) await db.insert(spaceMembers).values({ id: randomUUID(), space_id: id, user_id: user });
    return id;
  };
  const everyone = Object.values(ids);
  const rooms = {
    design: await room('design', 'public', everyone),
    ops: await room('ops', 'public', everyone),
    dm: await room('Ana Ruiz, Ben Okafor', 'dm', [ids.ana, ids.ben]),
  };
  await writeFile(output, JSON.stringify({
    orgId, password, rooms,
    people: Object.fromEntries(Object.entries(ids).map(([key, id]) => [key, { id, name: people[key as keyof typeof people].name, email: `${key}@northwind.example.test` }])),
  }, null, 2));
  console.log('Made-up evidence workspace Northwind Studio seeded; no real workspace used.');
} finally { await closeDb(); }
