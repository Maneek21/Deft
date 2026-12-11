import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import { messages, onboardingState, orgMembers, orgs, spaceMembers, spaces, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { deftyMessageCitation } from '../../src/lib/defty-message-source.js';
import { ensureDeftyMembership } from '../../src/lib/ensure-defty-membership.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Seeds one made-up workspace for the evidence run of the source-chip fix:
// a public channel #eng with a few CI updates, a Defty answer whose Sources
// are built by the same deftyMessageCitation helper Defty's tools use, and an
// older Defty answer saved the way answers were stored before the fix (raw
// time in the title). No AI model runs. Every person and message here is
// invented. Runs only against a disposable test database.

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_CITATION_FIXTURE_PATH;
if (!output) throw new Error('DEFT_CITATION_FIXTURE_PATH is required');

const daysAgo = (days: number, hour: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days, hour, 0, 0));
};

try {
  const orgId = randomUUID();
  const kaiId = randomUUID();
  const meiId = randomUUID();
  const spaceId = randomUUID();
  const password = 'citation-labels-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const kai = { id: kaiId, name: 'Kai Moreno', email: `kai-${kaiId}@example.test` };
  const mei = { id: meiId, name: 'Mei Lin Zhang', email: `mei-${meiId}@example.test` };

  await db.insert(orgs).values({ id: orgId, name: 'Beacon Labs', slug: `beacon-labs-${orgId}`, timezone: 'UTC' });
  await db.insert(users).values([
    { id: kaiId, name: kai.name, email: kai.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true },
    { id: meiId, name: mei.name, email: mei.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true },
  ]);
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: kaiId, role: 'owner' as const },
    { org_id: orgId, user_id: meiId, role: 'member' as const },
  ]);
  await db.insert(onboardingState).values([{ user_id: kaiId, completed: true }, { user_id: meiId, completed: true }]);
  const deftyId = await ensureDeftyMembership(orgId);
  await db.insert(spaces).values({ id: spaceId, org_id: orgId, name: 'eng', description: 'Engineering: builds, deploys, reviews', type: 'public', created_by: kaiId });
  await db.insert(spaceMembers).values([kaiId, meiId, deftyId].map(user_id => ({ space_id: spaceId, user_id })));

  type Seeded = { id: string; author: typeof kai; content: string; createdAt: Date };
  const human = (author: typeof kai, content: string, createdAt: Date): Seeded => ({ id: randomUUID(), author, content, createdAt });
  const lastYear = new Date(Date.UTC(new Date().getUTCFullYear() - 1, 10, 11, 10, 0, 0));
  const updates = [
    human(kai, 'Last year we cut the release from main and tagged it the same day.', lastYear),
    human(kai, 'rc2 is on staging: fixes the DNS message on mobile and two status page layout nits.', daysAgo(4, 9)),
    human(kai, 'CI on rc3 passed: load runs hold at 20k checks a minute.', daysAgo(3, 10)),
    human(mei, 'CI failed on the migration check for the split checks table. Looking at it now.', daysAgo(2, 11)),
    human(mei, 'Fixed the migration check; CI is green again on rc3.', daysAgo(1, 16)),
  ];
  for (const update of updates) {
    await db.insert(messages).values({ id: update.id, org_id: orgId, space_id: spaceId, user_id: update.author.id,
      content: update.content, created_at: update.createdAt });
  }

  // An older Defty answer, stored before the fix: its source titles carry the raw time.
  const legacyQuestionId = randomUUID();
  const legacyAnswerId = randomUUID();
  const legacyCitations = updates.slice(1, 3).map(update => ({
    type: 'message', id: update.id, title: `${update.author.name} · ${update.createdAt.toISOString()}`,
    url: `/chat?space=${encodeURIComponent(spaceId)}&message=${encodeURIComponent(update.id)}`,
  }));
  await db.insert(messages).values([
    { id: legacyQuestionId, org_id: orgId, space_id: spaceId, user_id: kaiId, content: '@Defty where is rc3 now?', created_at: daysAgo(3, 12) },
    { id: legacyAnswerId, org_id: orgId, space_id: spaceId, user_id: deftyId,
      content: 'rc2 is on staging with the DNS and layout fixes, and rc3 passed CI with load runs at 20k checks a minute.',
      metadata: { is_agent_reply: true, citations: legacyCitations }, created_at: daysAgo(3, 12) },
  ]);

  // Defty's answer as it is stored now: sources from the same helper its tools use.
  const questionId = randomUUID();
  const answerId = randomUUID();
  const sourced = [updates[2]!, updates[3]!, updates[4]!, updates[0]!];
  const citations = sourced.map(update => deftyMessageCitation({ id: update.id, spaceId, author: update.author.name, createdAt: update.createdAt }));
  const now = new Date();
  await db.insert(messages).values([
    { id: questionId, org_id: orgId, space_id: spaceId, user_id: kaiId,
      content: '@Defty sum up what CI posted here this week: which builds failed, which passed, and is anything still red?', created_at: new Date(now.getTime() - 60_000) },
    { id: answerId, org_id: orgId, space_id: spaceId, user_id: deftyId,
      content: 'rc3 passed CI with load runs at 20k checks a minute. CI then failed on the migration check for the split checks table, and Mei Lin Zhang fixed it the next day; CI is green again. Nothing is red now. Releases are still cut from main, as last year.',
      metadata: { is_agent_reply: true, citations }, created_at: new Date(now.getTime() - 30_000) },
  ]);

  await writeFile(output, JSON.stringify({
    orgId, spaceId, password, person: kai,
    answerId, answerText: 'Nothing is red now.',
    legacyAnswerId, legacyAnswerText: 'rc2 is on staging with the DNS and layout fixes',
    sources: sourced.map((update, index) => ({ id: update.id, author: update.author.name, createdAt: update.createdAt.toISOString(),
      title: citations[index]!.title, url: citations[index]!.url })),
    legacySources: updates.slice(1, 3).map((update, index) => ({ id: update.id, author: update.author.name, createdAt: update.createdAt.toISOString(),
      title: legacyCitations[index]!.title, url: legacyCitations[index]!.url })),
  }, null, 2));
  console.log('Synthetic source-chip evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
