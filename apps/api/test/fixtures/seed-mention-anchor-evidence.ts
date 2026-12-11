/**
 * Synthetic workspace for the document-mention anchor evidence (168 M4):
 * Jordan writes "Launch plan" in the Workspace drive, 40 paragraphs long, and
 * tags Sam in paragraph 32 ("p-rollback"). The stored document is scanned and
 * its mention published and delivered here, as the worker would, so the
 * browser run starts with Sam's notice in place. Made-up people only;
 * disposable database only.
 */
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { jsonToText } from '@deft/doc-schema';
import { users, orgs, orgMembers, onboardingState } from '@deft/db/schema';
import { documents } from '@deft/db/documents';
import { db, closeDb } from '../../src/lib/db.js';
import { deliverNativeMention, handleNativeMentionPublication } from '../../src/lib/native-mentions.js';
import { scanStoredDocumentMentions } from '../../src/lib/document-mentions.js';
import { ensureWorkspaceDrive } from '../../src/lib/drives.js';
import { createNativeMentionFixture } from './native-mentions.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_MENTION_FIXTURE_PATH;
if (!output) throw new Error('DEFT_MENTION_FIXTURE_PATH is required');
process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';

const TOPICS = ['Scope', 'Owners', 'Dates', 'Risks', 'Budget', 'Support', 'Docs', 'Training'];

try {
  const fixture = await createNativeMentionFixture();
  // One workspace, as the browser lab models it.
  await db.delete(orgMembers).where(eq(orgMembers.org_id, fixture.otherOrgId));
  await db.delete(orgs).where(eq(orgs.id, fixture.otherOrgId));

  const drive = await ensureWorkspaceDrive(fixture.orgId);
  const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
  const content: unknown[] = [{ type: 'heading', attrs: { id: 'h-top', level: 1 }, content: [{ type: 'text', text: 'Launch plan' }] }];
  for (let i = 1; i <= 40; i += 1) {
    if (i === 32) {
      content.push({ type: 'paragraph', attrs: { id: 'p-rollback' }, content: [
        { type: 'text', text: 'Rollback steps need a second pair of eyes: ' },
        { type: 'nativeMention', attrs: { kind: 'person', id: fixture.samId } },
        { type: 'text', text: ', please confirm them before Friday.' },
      ] });
    } else {
      content.push(paragraph(`p-${i}`, `${i}. ${TOPICS[i % TOPICS.length]}: notes for the launch, line ${i}.`));
    }
  }
  const json = { type: 'doc', content };
  const text = jsonToText(json as Parameters<typeof jsonToText>[0]);
  const body = JSON.stringify(json);
  const documentId = randomUUID();
  await db.insert(documents).values({
    id: documentId, org_id: fixture.orgId, drive_id: drive.id, title: 'Launch plan', content_json: json, content_text: text,
    size_bytes: Buffer.byteLength(body), created_by: fixture.ownerId, revision: 1,
  } as typeof documents.$inferInsert);

  await scanStoredDocumentMentions({
    orgId: fixture.orgId, documentId, editorIds: [fixture.ownerId], agentUserIds: [], actionIds: [], askerIds: [],
    previousJson: { type: 'doc', content: [] } as any, json: json as any, sizeBytes: 0, at: new Date(), revision: 1,
  });
  // Run the queued publication and delivery, as the worker would.
  for (let round = 0; round < 5; round += 1) {
    const jobs = (await db.execute(sql`SELECT id, name, data FROM job_queue WHERE org_id = ${fixture.orgId} AND status = 'pending'
      AND name IN ('native-mention-publish', 'native-mention-deliver') ORDER BY created_at, id`)) as unknown as
      { rows?: Array<{ id: string; name: string; data: any }> } & Array<{ id: string; name: string; data: any }>;
    const rows = Array.isArray(jobs) ? jobs : jobs.rows ?? [];
    if (rows.length === 0) break;
    for (const job of rows) {
      await db.execute(sql`UPDATE job_queue SET status = 'completed', completed_at = now() WHERE id = ${job.id}`);
      if (job.name === 'native-mention-publish') await handleNativeMentionPublication(job.data);
      else await deliverNativeMention(job.data.orgId, job.data.deliveryId);
    }
  }
  const notices = (await db.execute(sql`SELECT id, link FROM notifications WHERE org_id = ${fixture.orgId}
    AND user_id = ${fixture.samId} AND type = 'document_mention'`)) as any;
  const noticeRows = Array.isArray(notices) ? notices : notices.rows ?? [];
  if (noticeRows.length !== 1) throw new Error('Expected one document mention notice for Sam, got ' + noticeRows.length);

  const password = 'mentions-demo-only';
  for (const id of [fixture.ownerId, fixture.samId]) {
    await db.update(users).set({ password_hash: await bcrypt.hash(password, 10), email_verified: true }).where(eq(users.id, id));
  }
  await db.update(orgs).set({ settings: { onboarding_completed: true } }).where(eq(orgs.id, fixture.orgId));
  await db.insert(onboardingState).values([{ user_id: fixture.ownerId, completed: true }, { user_id: fixture.samId, completed: true }]);
  const [samRow] = await db.select().from(users).where(eq(users.id, fixture.samId));
  await writeFile(output, JSON.stringify({
    orgId: fixture.orgId, samEmail: samRow!.email, password, documentId, blockId: 'p-rollback',
    noticeId: noticeRows[0].id, link: noticeRows[0].link,
  }, null, 2));
  console.log('Synthetic mention anchor evidence fixture saved; no real workspace used.');
} finally { await closeDb(); }
