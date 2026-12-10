import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { strToU8, zipSync } from 'fflate';
import { onboardingState, orgs, users } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { buildDocxBuffer } from '../../src/lib/document-export-docx.js';
import { setupDrivesFixture } from './drives-fixture.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

if (!safeTestDatabaseUrl()) {
  throw new Error('Evidence fixtures require an explicitly disposable test database');
}

const fixturePath = process.env.DEFT_IMPEX_FIXTURE_PATH;
const filesDir = process.env.DEFT_IMPEX_FILES_DIR;
if (!fixturePath || !filesDir) {
  throw new Error('DEFT_IMPEX_FIXTURE_PATH and DEFT_IMPEX_FILES_DIR are required');
}

const PASSWORD = 'impex-evidence-demo-only';

let fx: Awaited<ReturnType<typeof setupDrivesFixture>> | null = null;
try {
  await mkdir(filesDir, { recursive: true });
  fx = await setupDrivesFixture('impex-evidence');
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  await db.update(orgs)
    .set({ name: 'Northwind Lab', slug: 'northwind-lab', settings: { onboarding_completed: true } })
    .where(eq(orgs.id, fx.orgId));
  await db.update(orgs)
    .set({ name: 'Harbor Works', slug: 'harbor-works', settings: { onboarding_completed: true } })
    .where(eq(orgs.id, fx.otherOrgId));

  // Made-up personas only (owner, member, viewer, guest, and another-workspace outsider).
  const mayaEmail = 'maya@northwind-lab.example';
  const devonEmail = 'devon@northwind-lab.example';
  const nadiaEmail = 'nadia@northwind-lab.example';
  const samiraEmail = 'samira@northwind-lab.example';
  const felixEmail = 'felix@harbor-works.example';

  await db.update(users)
    .set({ name: 'Maya Lin', email: mayaEmail, password_hash: passwordHash, email_verified: true })
    .where(eq(users.id, fx.people.owner));
  await db.update(users)
    .set({ name: 'Devon Park', email: devonEmail, password_hash: passwordHash, email_verified: true })
    .where(eq(users.id, fx.people.member));
  await db.update(users)
    .set({ name: 'Nadia Okafor', email: nadiaEmail, password_hash: passwordHash, email_verified: true })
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

  // Open handbook drive (Maya edits; Nadia views via read-only private drive below).
  const handbookDriveId = await fx.insertDrive({ kind: 'open', defaultRole: 'edit', name: 'Product Handbook' });
  const readOnlyDriveId = await fx.insertDrive({ kind: 'private', name: 'Published Policies' });
  await fx.addDriveMember(readOnlyDriveId, { user: fx.people.owner }, 'full');
  await fx.addDriveMember(readOnlyDriveId, { user: fx.people.member2 }, 'view');

  // Private drive that Devon has NO access to.
  const privateDriveId = await fx.insertDrive({ kind: 'private', name: 'Executive Vault' });
  await fx.addDriveMember(privateDriveId, { user: fx.people.owner }, 'full');

  const exportDocJson = {
    type: 'doc',
    content: [
      {
        type: 'heading',
        attrs: { id: 'h-overview', level: 2 },
        content: [{ type: 'text', text: 'Release Readiness Checklist' }],
      },
      {
        type: 'paragraph',
        attrs: { id: 'p-intro' },
        content: [
          { type: 'text', text: 'Northwind Lab coordinates ' },
          { type: 'text', text: 'quarterly launch milestones', marks: [{ type: 'bold' }] },
          { type: 'text', text: ' from this runbook.' },
        ],
      },
      {
        type: 'bulletList',
        attrs: { id: 'ul-1' },
        content: [
          { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Verify database upgrade path' }] }] },
          { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Archive final launch artifacts' }] }] },
        ],
      },
      {
        type: 'codeBlock',
        attrs: { id: 'cb-1', language: 'bash' },
        content: [{ type: 'text', text: 'echo "northwind-export-marker-707"' }],
      },
    ],
  };

  const exportDocId = await fx.insertDocument({
    driveId: handbookDriveId,
    title: 'Northwind Launch Runbook',
    json: exportDocJson,
  });

  const privateDocId = await fx.insertDocument({
    driveId: privateDriveId,
    title: 'Executive Vault Plan',
    json: {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { id: 'p-secret' }, content: [{ type: 'text', text: 'Confidential vault roadmap for Maya only.' }] },
      ],
    },
  });

  const readOnlyDocId = await fx.insertDocument({
    driveId: readOnlyDriveId,
    title: 'Travel Expense Policy',
    json: {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { id: 'p-policy' }, content: [{ type: 'text', text: 'Submit receipts within ten business days.' }] },
      ],
    },
  });

  // Synthetic made-up import files
  const mdPath = path.join(filesDir, 'field-notes.md');
  await writeFile(
    mdPath,
    [
      '# Field Research Summary',
      '',
      'Northwind Markdown fixture confirms **bold emphasis** and structured sections.',
      '',
      '- Interviewed twelve synthetic participants',
      '- Captured offline workflow priorities',
      '',
      'Marker: `NORTHWIND_MD_IMPORT_OK`',
    ].join('\n'),
    'utf8',
  );

  const htmlPath = path.join(filesDir, 'briefing.html');
  await writeFile(
    htmlPath,
    [
      '<!doctype html><html><head><title>Quarterly Briefing</title></head><body>',
      '<h1>Quarterly Briefing</h1>',
      '<p>Northwind HTML fixture verifies sanitized import with NORTHWIND_HTML_IMPORT_OK.</p>',
      '<script>window.__xss = true;</script>',
      '</body></html>',
    ].join('\n'),
    'utf8',
  );

  const docxPath = path.join(filesDir, 'vendor-spec.docx');
  const docxBuf = await buildDocxBuffer({
    title: 'Vendor Onboarding Spec',
    content: {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Integration Requirements' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Northwind Word fixture confirms NORTHWIND_DOCX_IMPORT_OK.' }] },
      ],
    },
  });
  await writeFile(docxPath, docxBuf);

  const notionZipPath = path.join(filesDir, 'notion-workspace.zip');
  const notionZip = zipSync({
    'Team Playbook a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4.md': strToU8(
      '# Team Playbook\n\nNorthwind Notion bundle confirms NORTHWIND_NOTION_IMPORT_OK.\n\nSee [Runbook Subpage](Team%20Playbook%20a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/Runbook%20Subpage%20b1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4.md).\n',
    ),
    'Team Playbook a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/Runbook Subpage b1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4.md': strToU8(
      '# Runbook Subpage\n\nNested page content NORTHWIND_NOTION_CHILD_OK.\n',
    ),
    'Tasks Database c1c2c3d4e5f6a1b2c3d4e5f6a1b2c3d4.csv': strToU8('Name,Status\nDemo task,Open\n'),
  });
  await writeFile(notionZipPath, notionZip);

  const corruptDocxPath = path.join(filesDir, 'corrupt-upload.docx');
  await writeFile(corruptDocxPath, Buffer.from('not-a-valid-zip-or-docx-payload', 'utf8'));

  const unsupportedPdfPath = path.join(filesDir, 'unsupported-sample.pdf');
  await writeFile(unsupportedPdfPath, Buffer.from('%PDF-1.4\n% synthetic sample\n%%EOF\n', 'utf8'));

  const oversizedMdPath = path.join(filesDir, 'oversized-note.md');
  await writeFile(oversizedMdPath, `# Oversized\n${'A'.repeat(5_300_000)}\n`, 'utf8');

  await writeFile(
    fixturePath,
    JSON.stringify(
      {
        orgId: fx.orgId,
        password: PASSWORD,
        mayaEmail,
        devonEmail,
        nadiaEmail,
        samiraEmail,
        felixEmail,
        handbookDriveId,
        readOnlyDriveId,
        privateDriveId,
        exportDocId,
        privateDocId,
        readOnlyDocId,
        files: {
          mdPath,
          htmlPath,
          docxPath,
          notionZipPath,
          corruptDocxPath,
          unsupportedPdfPath,
          oversizedMdPath,
        },
      },
      null,
      2,
    ),
  );
  console.log('Synthetic IMPEX evidence fixture saved; no real workspace used.');
} finally {
  if (fx) await fx.client.end();
  await closeDb();
}
