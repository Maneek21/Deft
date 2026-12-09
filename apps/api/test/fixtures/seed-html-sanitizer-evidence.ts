// Seed for the HTML sanitizer formatting and link navigation evidence pack (#805). Runs on CI only, against a
// disposable database. Every person and company here is made up.
//
// One workspace, Harbor Ridge Press, with Lina Ortega (owner) and Devon Cho (member):
//   - #general holds one plain message and one formatted HTML message (as the chat editor saves it) with bold, a
//     list, a quote, a code block, an @mention of Devon, the task reference #HRP-1, a link to another site and a link
//     inside the app. The formatted message is dated three hours ago so its time never changes between the two
//     browser passes (master, then #805).
//   - a direct message space between Lina and Devon, which the @mention links to.
//   - the project Autumn Catalog (prefix HRP) with task HRP-1, which the task chip and the in-app link open.
//   - today's daily standup, written in the simple markdown the dashboard turns into HTML with inline styles
//     (headings, bullets with bold, italic and inline code, numbered items and a quote).
// Both browser passes read these same rows; the API server is started once.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import bcrypt from 'bcryptjs';
import {
  users, orgs, orgMembers, onboardingState, spaces, spaceMembers, messages, projects, tasks, standups, automationRuns,
} from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { localClockAt, standupRunKey } from '../../src/lib/automation-schedule.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Evidence fixtures require an explicitly disposable test database');
const output = process.env.DEFT_EVIDENCE_FIXTURE_PATH;
if (!output) throw new Error('DEFT_EVIDENCE_FIXTURE_PATH is required');

// A plain local page served by the evidence script on another origin than the app (http://localhost:4010).
const OUTSIDE_URL = 'http://127.0.0.1:4099/print-spec';
const IN_APP_HREF = '/tasks?task=HRP-1';

try {
  const orgId = randomUUID();
  const password = 'html-sanitizer-evidence-only';
  const passwordHash = await bcrypt.hash(password, 10);
  const person = (name: string, slug: string) => ({ id: randomUUID(), name, email: `${slug}-${randomUUID().slice(0, 8)}@example.test` });
  const lina = person('Lina Ortega', 'lina.ortega');
  const devon = person('Devon Cho', 'devon.cho');
  const people = [lina, devon];
  const now = Date.now();

  await db.insert(orgs).values({ id: orgId, name: 'Harbor Ridge Press', slug: `harbor-ridge-press-${orgId}`, timezone: 'UTC' });
  await db.insert(users).values(people.map((p) => ({
    id: p.id, name: p.name, email: p.email, kind: 'human' as const, password_hash: passwordHash, email_verified: true, timezone: 'UTC',
  })));
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: lina.id, role: 'owner' as const },
    { org_id: orgId, user_id: devon.id, role: 'member' as const },
  ]);
  await db.insert(onboardingState).values(people.map((p) => ({ user_id: p.id, completed: true })));

  // #general and the direct message space. Both are marked read so no unread divider or badge moves between passes.
  const generalSpaceId = randomUUID();
  const dmSpaceId = randomUUID();
  await db.insert(spaces).values([
    { id: generalSpaceId, org_id: orgId, name: 'general', type: 'public' as const, is_default: true, created_by: lina.id },
    { id: dmSpaceId, org_id: orgId, name: 'DM', type: 'dm' as const, created_by: lina.id },
  ]);
  const readAt = new Date(now);
  await db.insert(spaceMembers).values([
    ...people.map((p) => ({ space_id: generalSpaceId, user_id: p.id, last_read_at: readAt })),
    ...people.map((p) => ({ space_id: dmSpaceId, user_id: p.id, last_read_at: readAt })),
  ]);

  // The project and task the chip and the in-app link open.
  const projectId = randomUUID();
  const taskId = randomUUID();
  const taskTitle = 'Approve the autumn catalog proofs';
  await db.insert(projects).values({ id: projectId, org_id: orgId, name: 'Autumn Catalog', prefix: 'HRP', lead_id: lina.id, task_counter: 1 });
  await db.insert(tasks).values({
    id: taskId, org_id: orgId, project_id: projectId, number: 1, title: taskTitle, status: 'in_review' as const,
    priority: 'p1' as const, assignee_id: devon.id, created_by: lina.id,
    description: 'Check the cover and interior proofs against the print specification.',
  });

  // The formatted message, exactly as the chat editor stores HTML. It is one line: the message body is shown with
  // white-space: pre-wrap, so line breaks between tags would add blank lines. The code block keeps its own lines.
  const formattedHtml = [
    '<p><strong>Autumn catalog proofs are ready</strong> for a final look before they go to the printer.</p>',
    '<ul style="list-style:disc;padding-left:20px;margin:4px 0"><li>Cover proof with the new harbor photo</li><li>Interior proof, pages 1 to 48</li></ul>',
    '<blockquote style="border-left:3px solid var(--primary-container);padding-left:12px;margin:6px 0;color:var(--on-surface-variant)">Please keep the spine text at the agreed size.</blockquote>',
    '<pre style="background:var(--surface-container-low);border-radius:6px;padding:12px 16px;font-family:var(--font-mono);font-size:0.75rem;line-height:1.5;margin:8px 0;overflow-x:auto"><code>trim size   8.5 x 11 in\nbleed       0.125 in\npaper       100 lb gloss</code></pre>',
    `<p>Owner: <a href="/chat?space=${dmSpaceId}" data-mention-id="${devon.id}" data-mention-name="Devon Cho" data-type="mention" target="_blank" class="px-1 py-0.5 rounded text-[13px] font-medium" style="background:rgba(212,168,83,0.15);color:var(--accent);text-decoration:none">@Devon Cho</a>, tracked in #HRP-1.</p>`,
    `<p>Reference: <a href="${OUTSIDE_URL}" class="underline" style="color:var(--accent)">External print specification</a> and the <a href="${IN_APP_HREF}" target="_blank" class="underline" style="color:var(--accent)">Autumn catalog board</a>.</p>`,
  ].join('');

  const at = (msAgo: number) => new Date(now - msAgo);
  const introId = randomUUID();
  const messageId = randomUUID();
  const dmMessageId = randomUUID();
  const dmMessageText = 'Proofs look good to me. I will send the cover notes this afternoon.';
  await db.insert(messages).values([
    { id: introId, org_id: orgId, space_id: generalSpaceId, user_id: devon.id, content: 'Morning, the autumn catalog proofs arrived from the printer.', created_at: at(4 * 3_600_000), updated_at: at(4 * 3_600_000) },
    { id: messageId, org_id: orgId, space_id: generalSpaceId, user_id: lina.id, content: formattedHtml, created_at: at(3 * 3_600_000), updated_at: at(3 * 3_600_000) },
    { id: dmMessageId, org_id: orgId, space_id: dmSpaceId, user_id: devon.id, content: dmMessageText, created_at: at(2 * 3_600_000), updated_at: at(2 * 3_600_000) },
  ]);

  // Today's standup. The dashboard reads the standup dated inside today (viewer time zone, UTC here), so it is dated
  // now. Its summary uses every pattern of the dashboard's simple markdown, each of which emits an inline style.
  const standupId = randomUUID();
  const standupSummary = [
    '## Harbor Ridge Press standup',
    '### Done yesterday',
    '- **Cover proof** approved by *Devon Cho*',
    '- Sent `catalog-v3.pdf` to the printer',
    '',
    '### Today',
    '1. Review the **interior proof**',
    '2. Confirm the *paper stock* with the printer',
    '',
    '> The print run is on track for the autumn catalog.',
  ].join('\n');
  await db.insert(standups).values({
    id: standupId, org_id: orgId, date: new Date(now), generated_by: lina.id, summary: standupSummary,
    raw_data: { audience: 'workspace_members', generator: 'fallback' },
  });
  // Mark the scheduled daily standup run delivered so the background worker does not
  // overwrite the seeded standup or post an extra message in #general on server boot.
  for (const offsetDays of [-1, 0, 1]) {
    const local = localClockAt(new Date(now + offsetDays * 86_400_000), 'UTC');
    if (!local) continue;
    await db.insert(automationRuns).values({
      id: randomUUID(),
      org_id: orgId,
      kind: 'standup',
      subject_id: local.dateKey,
      idempotency_key: standupRunKey(orgId, local.dateKey),
      scheduled_for: new Date(now),
      status: 'delivered',
      generator: 'fallback',
      context: { date_key: local.dateKey, requested_by: null },
      result_entity_id: standupId,
      started_at: new Date(now),
      completed_at: new Date(now),
    });
  }

  await writeFile(output, JSON.stringify({
    orgId, orgName: 'Harbor Ridge Press', password,
    owner: lina, devon,
    generalSpaceId, dmSpaceId, dmMessageText,
    messageId, introId, formattedHtml,
    projectId, taskId, taskKey: 'HRP-1', taskTitle, inAppHref: IN_APP_HREF,
    outsideUrl: OUTSIDE_URL,
    standupId, standupSummary,
    seededAt: new Date(now).toISOString(),
  }, null, 2));
  console.log('Synthetic HTML sanitizer evidence fixture saved; no real workspace used.');
} finally {
  await closeDb();
}
