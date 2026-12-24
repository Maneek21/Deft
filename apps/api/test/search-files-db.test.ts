/**
 * GET /api/search's files group: files in drives, found by name.
 *
 * A file is found by exactly the people driveFileRoleFor lets open it: by
 * their drive's role, or by a chat folder it sits under at any depth. Its
 * drive's name goes only to someone who can view the drive. The newest
 * version's name counts, and a file in the trash is never found.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/search-files-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { driveFileRoleFor } from '../src/lib/document-access.js';
import { driveFileRoutes } from '../src/routes/drive-files.js';
import { searchRoutes } from '../src/routes/search.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('search-files', {
    routes: [{ path: '/api/search', app: searchRoutes }, { path: '/api/drive-files', app: driveFileRoutes }],
  });
});

after(async () => {
  try {
    if (fx) {
      const orgs = [fx.orgId, fx.otherOrgId];
      for (const table of ['drive_file_versions', 'drive_files', 'files']) {
        await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
      }
      await fx.teardown();
    }
  } finally {
    await closeDb();
  }
});

type Hit = {
  id: string; name: string; mime_type: string; url: string; folder_name: string | null;
  drive: { name: string; kind: string; is_mine: boolean; owner_name: string | null } | null;
};

async function insertFile(i: { driveId: string; folderId?: string; name: string; deleted?: boolean; minutesAgo?: number }): Promise<string> {
  const id = randomUUID();
  const stored = randomUUID();
  const q = (text: string, values: unknown[]) => fx.client.query(text, values);
  await q(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key, detected_mime_type, attachment_kind, processing_status)
    SELECT $1, d.org_id, d.created_by, $3, 'application/pdf', 10, $1, 'application/pdf', 'pdf', 'ready' FROM drives d WHERE d.id = $2`, [stored, i.driveId, i.name]);
  await q(`INSERT INTO drive_files (id, org_id, drive_id, folder_id, name, current_file_id, created_by, updated_by, is_deleted, deleted_at, updated_at)
    SELECT $1, d.org_id, d.id, $3, $4, $5, d.created_by, d.created_by, $6::boolean, CASE WHEN $6::boolean THEN now() END,
      now() - make_interval(mins => $7::int) FROM drives d WHERE d.id = $2`,
  [id, i.driveId, i.folderId ?? null, i.name, stored, i.deleted === true, i.minutesAgo ?? 0]);
  await q(`INSERT INTO drive_file_versions (id, org_id, drive_file_id, file_id, version_number)
    SELECT $1, org_id, id, $3, 1 FROM drive_files WHERE id = $2`, [randomUUID(), id, stored]);
  return id;
}

async function namedFolder(driveId: string, name: string, parentFolderId?: string): Promise<string> {
  const id = await fx.insertFolder({ driveId, parentFolderId });
  await fx.client.query('UPDATE doc_folders SET name = $2 WHERE id = $1', [id, name]);
  return id;
}

async function searchAs(userId: string, q: string): Promise<{ files: Hit[]; text: string }> {
  const res = await fx.request(userId, 'GET', `/api/search?q=${encodeURIComponent(q)}`);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return { files: JSON.parse(text).files, text };
}
const found = async (userId: string, q: string) => (await searchAs(userId, q)).files.map((file) => file.id);

test('a file is found by part of its name, with its drive, folder and page', { skip }, async () => {
  const { member } = fx.people;
  const folder = await namedFolder(fx.workspaceDriveId, 'Contracts');
  const id = await insertFile({ driveId: fx.workspaceDriveId, folderId: folder, name: 'Harbour lease.pdf' });
  for (const q of ['Harb', 'harbour', 'our lea', 'lease.pdf', '  HARBOUR  ']) assert.deepEqual(await found(member, q), [id], q);
  assert.deepEqual(await found(member, 'harbour rent'), []);
  const { files: [hit] } = await searchAs(member, 'harbour');
  assert.deepEqual({ ...hit, updated_at: undefined }, {
    id, name: 'Harbour lease.pdf', mime_type: 'application/pdf', url: `/f/${id}`, folder_name: 'Contracts',
    drive: { name: 'Workspace', kind: 'open', is_mine: false, owner_name: null }, updated_at: undefined,
  });
  const blank = await fx.request(member, 'GET', '/api/search?q=');
  assert.deepEqual((await blank.json() as { files: Hit[] }).files, []);
  assert.deepEqual(await found(member, '   '), [], 'spaces alone find no file');
  assert.deepEqual(await found(member, 'x'.repeat(5000)), [], 'longer than any name');
});

test('spaces also match dots, underscores and hyphens in a name', { skip }, async () => {
  const { member } = fx.people;
  const id = await insertFile({ driveId: fx.workspaceDriveId, name: 'report-final_v2.pdf' });
  for (const q of ['final v2', 'report final v2', 'v2 pdf', 'final_v2', 'rt fin', 'final  v2']) assert.deepEqual(await found(member, q), [id], q);
  for (const q of ['final-v2', 'v2 final', 'final v3']) assert.deepEqual(await found(member, q), [], q);
});

test('%, _, \\ and pattern signs match themselves', { skip }, async () => {
  const { member } = fx.people;
  const add = (name: string) => insertFile({ driveId: fx.workspaceDriveId, name });
  const percent = await add('zq 50% off.txt');
  await add('zq 500 off.txt');
  const under = await add('zq a_b.txt');
  await add('zq axb.txt');
  const signs = await add('zq (draft) [1] a+b.txt');
  assert.deepEqual(await found(member, 'q 50%'), [percent]);
  assert.deepEqual(await found(member, '50% off'), [percent]);
  assert.deepEqual(await found(member, 'zq a_b'), [under]);
  assert.deepEqual(await found(member, 'zq (draft) [1] a+b'), [signs]);
  for (const q of ['zq .*', 'zq \\w', '*** zq', '(?i) zq', 'zq )', '\\ zq']) assert.deepEqual(await found(member, q), [], q);
});

test('names that begin with the words come first, then the newest; five at most', { skip }, async () => {
  const { member } = fx.people;
  const add = (name: string, minutesAgo: number) => insertFile({ driveId: fx.workspaceDriveId, name, minutesAgo });
  const middle = await add('old budget plan.txt', 0);
  const older = await add('budget_plan a.txt', 20);
  const newer = await add('Budget plan b.txt', 10);
  assert.deepEqual(await found(member, 'budget plan'), [newer, older, middle]);
  for (let i = 0; i < 4; i += 1) await add(`budget plan extra ${i}.txt`, 30 + i);
  assert.equal((await found(member, 'budget plan')).length, 5);
});

test('the trash is never searched; a renamed file is found by its present name only', { skip }, async () => {
  const { member, owner } = fx.people;
  await insertFile({ driveId: fx.workspaceDriveId, name: 'Discarded sketch.png', deleted: true });
  for (const person of [member, owner]) assert.deepEqual(await found(person, 'discarded'), []);
  const id = await insertFile({ driveId: fx.workspaceDriveId, name: 'Working title.txt' });
  const renamed = await fx.request(member, 'PATCH', `/api/drive-files/${id}`, { name: 'Settled title.txt' });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  assert.deepEqual(await found(member, 'working title'), []);
  assert.deepEqual(await found(member, 'settled'), [id]);
});

test('a file with a second version is listed once, as its newest version', { skip }, async () => {
  const { member } = fx.people;
  const id = await insertFile({ driveId: fx.workspaceDriveId, name: 'Platypus poster' });
  const stored = randomUUID();
  await fx.client.query(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key, detected_mime_type, attachment_kind, processing_status)
    VALUES ($1, $2, $3, 'Platypus poster', 'image/png', 20, $1, 'image/png', 'image', 'ready')`, [stored, fx.orgId, member]);
  await fx.client.query('INSERT INTO drive_file_versions (id, org_id, drive_file_id, file_id, version_number) VALUES ($1, $2, $3, $4, 2)', [randomUUID(), fx.orgId, id, stored]);
  await fx.client.query('UPDATE drive_files SET current_file_id = $2, version_count = 2 WHERE id = $1', [id, stored]);
  assert.deepEqual((await searchAs(member, 'platypus')).files.map((f) => [f.id, f.mime_type]), [[id, 'image/png']]);
});

test('private and personal drives: only the people the drive names', { skip }, async () => {
  const { owner, admin, member, member2, guest, agentUser, outsider } = fx.people;
  const drive = await fx.insertDrive({ kind: 'private', name: 'Board vault' });
  await fx.addDriveMember(drive, { user: member }, 'view');
  const folder = await namedFolder(drive, 'Quiet corner');
  const id = await insertFile({ driveId: drive, folderId: folder, name: 'Minutes quokka.txt' });
  assert.deepEqual(await found(member, 'quokka'), [id]);
  for (const person of [owner, admin, member2, guest, agentUser, outsider]) {
    const { files, text } = await searchAs(person, 'quokka');
    assert.deepEqual(files, []);
    for (const name of ['Minutes', 'Board vault', 'Quiet corner']) assert.ok(!text.includes(name), name);
  }
  await fx.addDriveMember(drive, { space: fx.spaces.other }, 'comment');
  assert.deepEqual(await found(member2, 'quokka'), [id], 'through a chat the drive names');
  await fx.client.query('DELETE FROM drive_members WHERE drive_id = $1', [drive]);
  for (const person of [member, member2]) assert.deepEqual(await found(person, 'quokka'), [], 'removed from the drive');

  const personal = await fx.insertDrive({ kind: 'personal', ownerUserId: member, name: 'My drive' });
  const mine = await insertFile({ driveId: personal, name: 'Diary quokka.txt' });
  assert.deepEqual((await searchAs(member, 'quokka')).files.map((f) => [f.id, f.drive?.is_mine, f.drive?.owner_name]), [[mine, true, null]]);
  assert.deepEqual(await found(owner, 'quokka'), []);
  await fx.addDriveMember(personal, { user: member2 }, 'view');
  assert.equal((await searchAs(member2, 'quokka')).files[0]!.drive!.owner_name, 'member');
  const stranger = await fx.addPerson({ role: 'guest' });
  await fx.addDriveMember(personal, { user: stranger }, 'view');
  assert.deepEqual((await searchAs(stranger, 'quokka')).files.map((f) => [f.id, f.drive?.owner_name]), [[mine, null]],
    'a guest who shares no chat with the owner is not told their name');
});

test('a chat folder: its files at every depth, without the drive’s name, and nothing beside it', { skip }, async () => {
  const { owner, member, member2, guest, agentUser, admin, outsider } = fx.people;
  const drive = await fx.insertDrive({ kind: 'private', name: 'Hidden atlas' });
  await fx.addDriveMember(drive, { user: owner }, 'full');
  const above = await namedFolder(drive, 'Above secret');
  const linked = await namedFolder(drive, 'Shared here', above);
  const sub = await namedFolder(drive, 'Sub one', linked);
  const deep = await namedFolder(drive, 'Sub two', sub);
  const beside = await namedFolder(drive, 'Beside secret', above);
  await fx.linkFolder(linked, fx.spaces.team, 'view');
  const inside = [];
  for (const folderId of [linked, sub, deep]) inside.push(await insertFile({ driveId: drive, folderId, name: 'wombat inside.txt' }));
  for (const folderId of [undefined, above, beside]) await insertFile({ driveId: drive, folderId, name: 'wombat outside.txt' });

  for (const person of [member, member2, guest, agentUser]) {
    const { files, text } = await searchAs(person, 'wombat');
    assert.deepEqual(files.map((f) => f.id).sort(), [...inside].sort());
    assert.deepEqual(files.map((f) => f.folder_name).sort(), ['Shared here', 'Sub one', 'Sub two']);
    assert.ok(files.every((f) => f.drive === null));
    for (const name of ['Hidden atlas', 'secret', 'outside']) assert.ok(!text.includes(name), name);
  }
  for (const person of [admin, outsider]) assert.deepEqual(await found(person, 'wombat'), []);
  assert.equal((await searchAs(owner, 'wombat')).files[0]!.drive!.name, 'Hidden atlas');

  await fx.removeSpaceMember(fx.spaces.team, guest);
  assert.deepEqual(await found(guest, 'wombat'), [], 'left the chat');
  await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.team, guest]);
  await fx.client.query('UPDATE drives SET frozen_at = now() WHERE id = $1', [drive]);
  for (const person of [owner, member, guest]) assert.deepEqual(await found(person, 'wombat'), [], 'frozen');
  await fx.client.query('UPDATE drives SET frozen_at = NULL, is_deleted = true WHERE id = $1', [drive]);
  for (const person of [owner, member, guest]) assert.deepEqual(await found(person, 'wombat'), [], 'deleted');
});

test('someone removed from the workspace, or a paused agent, finds nothing', { skip }, async () => {
  const id = await insertFile({ driveId: fx.workspaceDriveId, name: 'Numbat list.txt' });
  const leaver = await fx.addPerson();
  assert.deepEqual(await found(leaver, 'numbat'), [id]);
  await fx.client.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [leaver]);
  assert.deepEqual(await found(leaver, 'numbat'), []);
  const employee = randomUUID();
  const agent = await fx.addPerson({ kind: 'agent', agentEmployeeId: employee });
  await fx.addDriveMember(fx.workspaceDriveId, { user: agent }, 'view');
  assert.deepEqual(await found(agent, 'numbat'), [id]);
  await fx.client.query('UPDATE agent_employees SET is_active = false WHERE id = $1', [employee]);
  assert.deepEqual(await found(agent, 'numbat'), []);
});

test('for every person and every file, search and opening agree', { skip }, async () => {
  const people = [...Object.values(fx.people), await fx.addPerson({ role: 'guest' }), await fx.addPerson({ role: 'admin' }),
    await fx.addPerson({ active: false }), await fx.addPerson({ kind: 'agent' })];
  const roles = ['view', 'comment', 'edit', 'full'] as const;
  let at = 0;
  const all: Array<{ id: string; name: string }> = [];
  const add = async (driveId: string, folderId?: string, deleted = false) => {
    const name = `sweep-${String(at++).padStart(3, '0')}.txt`;
    all.push({ id: await insertFile({ driveId, folderId, name, deleted }), name });
  };
  for (const kind of ['open', 'private', 'personal'] as const) {
    for (const state of ['live', 'frozen', 'deleted'] as const) {
      for (const grant of ['none', 'person', 'chat'] as const) {
        const ownerUserId = kind === 'personal' ? await fx.addPerson() : undefined;
        const drive = await fx.insertDrive({ kind, defaultRole: kind === 'open' ? roles[at % 3] : undefined, ownerUserId });
        if (grant === 'person') await fx.addDriveMember(drive, { user: people[at % 5]! }, roles[at % 4]!);
        if (grant === 'chat') await fx.addDriveMember(drive, { space: fx.spaces.other }, roles[at % 4]!);
        const top = await fx.insertFolder({ driveId: drive });
        const mid = await fx.insertFolder({ driveId: drive, parentFolderId: top });
        const low = await fx.insertFolder({ driveId: drive, parentFolderId: mid });
        // A chat holds one folder, so each drive gets a chat of its own, with half of the people.
        const chat = randomUUID();
        await fx.client.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'sweep', 'private', $3)`, [chat, fx.orgId, fx.people.owner]);
        for (const [n, person] of people.entries()) {
          if (n % 2 === at % 2) await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), chat, person]);
        }
        await fx.linkFolder(mid, chat, 'view');
        for (const folder of [undefined, top, mid, low]) await add(drive, folder);
        await add(drive, low, true);
        if (state === 'frozen') await fx.client.query('UPDATE drives SET frozen_at = now() WHERE id = $1', [drive]);
        if (state === 'deleted') await fx.client.query('UPDATE drives SET is_deleted = true WHERE id = $1', [drive]);
      }
    }
  }
  let opened = 0;
  for (const person of people) {
    const { rows } = await fx.client.query<{ org_id: string }>('SELECT org_id FROM org_members WHERE user_id = $1', [person]);
    for (const file of all) {
      const canOpen = await driveFileRoleFor(person, rows[0]!.org_id, file.id) !== null;
      if (canOpen) opened += 1;
      assert.deepEqual(await found(person, file.name), canOpen ? [file.id] : [], `${person} ${file.name}`);
    }
  }
  assert.ok(opened > 50, `the sweep has files people can open (${opened})`);
});

test('no files are listed while files in drives are switched off', { skip }, async () => {
  const was = process.env.DEFT_DRIVE_FILES_ENABLED;
  const id = await insertFile({ driveId: fx.workspaceDriveId, name: 'Bilby notes.txt' });
  try {
    process.env.DEFT_DRIVE_FILES_ENABLED = 'false';
    assert.deepEqual(await found(fx.people.member, 'bilby'), []);
  } finally {
    if (was === undefined) delete process.env.DEFT_DRIVE_FILES_ENABLED; else process.env.DEFT_DRIVE_FILES_ENABLED = was;
  }
  assert.deepEqual(await found(fx.people.member, 'bilby'), [id]);
});
