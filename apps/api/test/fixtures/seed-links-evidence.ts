import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { onboardingState, orgs, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { documentLinkedIn } from '../../src/lib/document-links.js';
import { setupDrivesFixture } from './drives-fixture.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) {
  throw new Error('Evidence fixtures require an explicitly disposable test database');
}

const benchMode = process.argv.includes('--bench');
const fixturePath = process.env.DEFT_LINKS_FIXTURE_PATH;
if (!benchMode && !fixturePath) {
  throw new Error('DEFT_LINKS_FIXTURE_PATH is required');
}

const PASSWORD = 'links-evidence-demo-only';

async function runBacklinkBenchmark() {
  const evidenceDir = process.env.DEFT_LINKS_EVIDENCE_DIR;
  let fx: Awaited<ReturnType<typeof setupDrivesFixture>> | null = null;
  try {
    fx = await setupDrivesFixture('links-bench');
    const driveId = await fx.insertDrive({ kind: 'open', defaultRole: 'edit', name: 'Benchmark Drive' });
    const targetId = await fx.insertDocument({
      driveId,
      title: 'Benchmark Target Document',
      json: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Target document for backlink scale benchmark.' }] }],
      },
    });

    const linkingJson = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Quarterly architecture notes referencing ' },
            { type: 'text', text: 'Benchmark Target Document', marks: [{ type: 'link', attrs: { href: `/d/${targetId}` } }] },
            { type: 'text', text: ' alongside standard engineering milestones and review checklists.' },
          ],
        },
      ],
    };
    const fillerJson = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Weekly Project Notes' }] },
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'Synthetic workspace document body with realistic length for backlink scan benchmarking. Covers sprint planning, deployment verification, customer feedback notes, and architecture decisions without referencing the benchmark target.',
            },
          ],
        },
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'Follow-up tasks include updating API documentation, validating upgrade scripts, and reviewing dashboard latency metrics across staging environments.',
            },
          ],
        },
      ],
    };
    const fillerStr = JSON.stringify(fillerJson);
    const fillerText = 'Weekly Project Notes Synthetic workspace document body for backlink scan benchmarking.';
    const fillerBytes = Buffer.byteLength(fillerStr);

    for (let i = 1; i <= 5; i++) {
      await fx.insertDocument({ driveId, title: `Linking Bench Doc ${i}`, json: linkingJson });
    }

    const insertFillerBatch = async (count: number) => {
      await fx!.client.query(
        `INSERT INTO documents (id, org_id, drive_id, title, content_json, content_text, size_bytes, created_by, is_deleted)
         SELECT gen_random_uuid()::text, $1, $2, 'Bench Filler ' || g, $3::jsonb, $4, $5::int, $6, false
         FROM generate_series(1, $7) AS g`,
        [fx!.orgId, driveId, fillerStr, fillerText, fillerBytes, fx!.people.owner, count],
      );
    };

    const measure = async (totalDocs: number) => {
      await fx!.client.query('ANALYZE documents');
      // Warmup query
      const warm = await documentLinkedIn({ orgId: fx!.orgId, userId: fx!.people.owner }, targetId);
      assert.equal(warm.length, 5, `Expected 5 backlinks at ${totalDocs} docs, got ${warm.length}`);

      const samples: number[] = [];
      for (let i = 0; i < 5; i++) {
        const start = performance.now();
        const rows = await documentLinkedIn({ orgId: fx!.orgId, userId: fx!.people.owner }, targetId);
        const elapsed = Number((performance.now() - start).toFixed(2));
        assert.equal(rows.length, 5);
        samples.push(elapsed);
      }
      const sorted = [...samples].sort((a, b) => a - b);
      const medianMs = sorted[Math.floor(sorted.length / 2)]!;
      const result = {
        documents: totalDocs,
        backlinks_found: 5,
        runs_ms: samples,
        min_ms: sorted[0]!,
        median_ms: medianMs,
        max_ms: sorted[sorted.length - 1]!,
      };
      console.log(
        `BENCH [backlinks-${totalDocs}] docs=${totalDocs} backlinks=5 min=${result.min_ms}ms median=${result.median_ms}ms max=${result.max_ms}ms runs=[${samples.join(', ')}]`,
      );
      return result;
    };

    // 1 target + 5 linking + 1994 filler = 2,000 docs
    await insertFillerBatch(1994);
    const at2k = await measure(2000);

    // +8,000 filler = 10,000 docs
    await insertFillerBatch(8000);
    const at10k = await measure(10000);

    if (evidenceDir) {
      const summaryPath = path.join(evidenceDir, 'summary.json');
      try {
        const summary = JSON.parse(await readFile(summaryPath, 'utf8'));
        summary.backlink_benchmark = { at_2000_docs: at2k, at_10000_docs: at10k };
        await writeFile(summaryPath, JSON.stringify(summary, null, 2));
      } catch {
        // summary.json absent if bench run standalone
      }
    }
  } finally {
    if (fx) await fx.client.end();
    await closeDb();
  }
}

if (benchMode) {
  await runBacklinkBenchmark();
} else {
  let fx: Awaited<ReturnType<typeof setupDrivesFixture>> | null = null;
  try {
    fx = await setupDrivesFixture('links-evidence');

    const passwordHash = await bcrypt.hash(PASSWORD, 10);
    await db.update(orgs)
      .set({ name: 'Cedar Studio', slug: 'cedar-studio', settings: { onboarding_completed: true } })
      .where(eq(orgs.id, fx.orgId));
    await db.update(orgs)
      .set({ name: 'Oak Labs', slug: 'oak-labs', settings: { onboarding_completed: true } })
      .where(eq(orgs.id, fx.otherOrgId));

    // Made-up personas only (owner, member, read-only viewer, guest, and other-workspace outsider).
    const tessaEmail = 'tessa@cedar-studio.example';
    const owenEmail = 'owen@cedar-studio.example';
    const priyaEmail = 'priya@cedar-studio.example';
    const samiraEmail = 'samira@cedar-studio.example';
    const felixEmail = 'felix@oak-labs.example';

    await db.update(users)
      .set({ name: 'Tessa Sato', email: tessaEmail, password_hash: passwordHash, email_verified: true })
      .where(eq(users.id, fx.people.owner));
    await db.update(users)
      .set({ name: 'Owen Reid', email: owenEmail, password_hash: passwordHash, email_verified: true })
      .where(eq(users.id, fx.people.member));
    await db.update(users)
      .set({ name: 'Priya Nair', email: priyaEmail, password_hash: passwordHash, email_verified: true })
      .where(eq(users.id, fx.people.member2));
    await db.update(users)
      .set({ name: 'Samira Haddad', email: samiraEmail, password_hash: passwordHash, email_verified: true })
      .where(eq(users.id, fx.people.guest));
    await db.update(users)
      .set({ name: 'Felix Brandt', email: felixEmail, password_hash: passwordHash, email_verified: true })
      .where(eq(users.id, fx.people.outsider));

    await db.insert(onboardingState).values([
      { user_id: fx.people.owner, completed: true },
      { user_id: fx.people.member, completed: true },
      { user_id: fx.people.member2, completed: true },
      { user_id: fx.people.guest, completed: true },
      { user_id: fx.people.outsider, completed: true },
    ]).onConflictDoNothing();

    // Open drive visible to Tessa and Owen (NOT guests, NOT other workspaces).
    const designDriveId = await fx.insertDrive({ kind: 'open', defaultRole: 'edit', name: 'Design Docs' });

    // Private drive visible ONLY to Tessa (for backlink isolation verification).
    const privateDriveId = await fx.insertDrive({ kind: 'private', name: 'Leadership Notes' });
    await fx.addDriveMember(privateDriveId, { user: fx.people.owner }, 'full');

    // Read-only private drive where Priya has view-only access.
    const readOnlyDriveId = await fx.insertDrive({ kind: 'private', name: 'Published Specs' });
    await fx.addDriveMember(readOnlyDriveId, { user: fx.people.owner }, 'full');
    await fx.addDriveMember(readOnlyDriveId, { user: fx.people.member2 }, 'view');

    const targetDocId = await fx.insertDocument({
      driveId: designDriveId,
      title: 'Design System Overview',
      json: {
        type: 'doc',
        content: [
          { type: 'heading', attrs: { id: 'h-ds', level: 2 }, content: [{ type: 'text', text: 'Color and Typography Tokens' }] },
          { type: 'paragraph', attrs: { id: 'p-ds' }, content: [{ type: 'text', text: 'Shared primitives for Cedar Studio surfaces.' }] },
        ],
      },
    });

    // Share ONLY Design System Overview with guest Samira (view), without granting
    // open-drive or private-drive access, to prove zero backlink leakage to guests.
    await fx.share(targetDocId, { user: fx.people.guest }, 'view');

    // Seed a private document linking to Design System Overview to verify viewer isolation in Mentioned-in.
    const privateLinkingDocId = await fx.insertDocument({
      driveId: privateDriveId,
      title: 'Confidential Q4 Goals',
      json: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            attrs: { id: 'p-priv-link' },
            content: [
              { type: 'text', text: 'Aligned with ' },
              {
                type: 'text',
                text: 'Design System Overview',
                marks: [{ type: 'link', attrs: { href: `/d/${targetDocId}` } }],
              },
              { type: 'text', text: ' for private leadership planning.' },
            ],
          },
        ],
      },
    });

    // Seed a public linking document as well so initial backlinks are immediately visible even before live flush.
    const publicLinkingDocId = await fx.insertDocument({
      driveId: designDriveId,
      title: 'Component Migration Notes',
      json: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            attrs: { id: 'p-pub-link' },
            content: [
              { type: 'text', text: 'References ' },
              {
                type: 'text',
                text: 'Design System Overview',
                marks: [{ type: 'link', attrs: { href: `/d/${targetDocId}` } }],
              },
              { type: 'text', text: ' and ' },
              {
                type: 'text',
                text: 'External Style Guide',
                marks: [{ type: 'link', attrs: { href: 'https://cedar-studio.example/style-guide' } }],
              },
              { type: 'text', text: ' for button tokens.' },
            ],
          },
        ],
      },
    });

    // Main editor workspace document for Tessa to exercise [[, sub-page creation, Cmd+K, headings, shortcuts.
    const editorDocId = await fx.insertDocument({
      driveId: designDriveId,
      title: 'API Guidelines',
      json: {
        type: 'doc',
        content: [
          { type: 'paragraph', attrs: { id: 'p-select' }, content: [{ type: 'text', text: 'Select this phrase to test inline linking.' }] },
          { type: 'paragraph', attrs: { id: 'p-heading' }, content: [{ type: 'text', text: 'Heading shortcut target line' }] },
          { type: 'paragraph', attrs: { id: 'p-link' }, content: [{ type: 'text', text: 'Link here: ' }] },
        ],
      },
    });

    const readOnlyDocId = await fx.insertDocument({
      driveId: readOnlyDriveId,
      title: 'Published Architecture Spec',
      json: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            attrs: { id: 'p-ro' },
            content: [
              { type: 'text', text: 'Read-only specification text for Priya referencing ' },
              {
                type: 'text',
                text: 'Design System Overview',
                marks: [{ type: 'link', attrs: { href: `/d/${targetDocId}` } }],
              },
              { type: 'text', text: ' and ' },
              {
                type: 'text',
                text: 'External RFC',
                marks: [{ type: 'link', attrs: { href: 'https://cedar-studio.example/rfc' } }],
              },
              { type: 'text', text: '.' },
            ],
          },
        ],
      },
    });

    await writeFile(
      fixturePath!,
      JSON.stringify(
        {
          orgId: fx.orgId,
          password: PASSWORD,
          tessaEmail,
          owenEmail,
          priyaEmail,
          samiraEmail,
          felixEmail,
          designDriveId,
          privateDriveId,
          readOnlyDriveId,
          targetDocId,
          privateLinkingDocId,
          publicLinkingDocId,
          editorDocId,
          readOnlyDocId,
        },
        null,
        2,
      ),
    );
    console.log('Synthetic LINKS evidence fixture saved; no real workspace used.');
  } finally {
    if (fx) await fx.client.end();
    await closeDb();
  }
}
