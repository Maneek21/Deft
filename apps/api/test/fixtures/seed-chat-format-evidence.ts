// Seed for the chat message formatting evidence pack (#798). Runs on CI only, against a disposable database. Every
// person and company here is made up.
//
// One workspace, Lantern Bakery Co, with Nisha Rao (owner), Priya Shah and Tomas Berg (members), and one channel,
// #kitchen-notes, holding ordinary formatted messages (bold, a list, a link, a mention, a code block) and one thread.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { users, orgs, orgMembers, onboardingState, spaces, spaceMembers, messages } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_EVIDENCE_FIXTURE_PATH;
if (!output) throw new Error('DEFT_EVIDENCE_FIXTURE_PATH is required');

try {
  const orgId = randomUUID();
  const password = 'chat-format-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (name: string, slug: string) => ({ id: randomUUID(), name, email: `${slug}-${randomUUID().slice(0, 8)}@example.test` });
  const owner = person('Nisha Rao', 'nisha');
  const priya = person('Priya Shah', 'priya');
  const tomas = person('Tomas Berg', 'tomas');
  const people = [owner, priya, tomas];

  await db.insert(orgs).values({ id: orgId, name: 'Lantern Bakery Co', slug: `lantern-bakery-${orgId}`, settings: { onboarding_completed: true } });
  await db.insert(users).values(people.map((p) => ({
    id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true,
  })));
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: owner.id, role: 'owner' },
    { org_id: orgId, user_id: priya.id, role: 'member' },
    { org_id: orgId, user_id: tomas.id, role: 'member' },
  ]);
  await db.insert(onboardingState).values(people.map((p) => ({ user_id: p.id, completed: true })));

  const spaceId = randomUUID();
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'kitchen-notes', type: 'public', created_by: owner.id });
  await db.insert(spaceMembers).values(people.map((p) => ({ space_id: spaceId, user_id: p.id })));

  // Each message is plain markdown text, as an agent or an integration posts it, so it is formatted by
  // NativeMentionMarkdown in the channel and in the thread.
  const start = Date.now() - 60 * 60_000;
  let minute = 0;
  const message = (author: { id: string }, content: string, parentId: string | null = null) => {
    minute += 2;
    const at = new Date(start + minute * 60_000);
    return { id: randomUUID(), org_id: orgId, space_id: spaceId, user_id: author.id, content, parent_id: parentId, created_at: at, updated_at: at };
  };
  const channel = [
    message(owner, 'Morning all. **Ovens are on at 5:00** and the first bake is sourdough.'),
    message(priya, 'Prep list for today:\n\n- Proof the rye\n- Laminate the croissant dough\n- Label the allergen tubs'),
    message(tomas, 'The new supplier sent their [spring flour price list](https://example.com/flour-prices).'),
    message(owner, `Thanks <@${priya.id}|Priya Shah>, can you check the proofing temperature before 6?`),
    message(priya, 'Oven settings we agreed:\n\n```\ndeck oven    230C  steam 12s\nconvection   190C  fan 2\n```'),
  ];
  const parent = channel[1]!;
  const thread = [
    message(tomas, 'Rye is **proofing** now, about 40 minutes left.', parent.id),
    message(owner, 'Great. Notes for tomorrow:\n\n- Order more `rye flour`\n- Check the [cleaning rota](https://example.com/cleaning-rota)', parent.id),
    message(priya, `Done, <@${owner.id}|Nisha Rao>. The croissant dough is in the fridge.`, parent.id),
  ];
  await db.insert(messages).values([...channel, ...thread]);

  await writeFile(output, JSON.stringify({
    orgId, orgName: 'Lantern Bakery Co', password, owner, priya, tomas, spaceId, spaceName: 'kitchen-notes', threadParentId: parent.id,
  }, null, 2));
  console.log('Synthetic chat formatting evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
