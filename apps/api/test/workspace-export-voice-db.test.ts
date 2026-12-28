/**
 * Voice messages in the workspace export: each export holds the ones its
 * person can play in Deft, with the recording and the text.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api test test/workspace-export-voice-db.test.ts
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { dropExportWorld, seedExportWorld, type ExportWorld } from './fixtures/workspace-export-fixture.js';
import { exportWorkspace, type ExportOptions } from '../src/lib/workspace-export/export.js';
import { closeDb } from '../src/lib/db.js';
import { canAccessClip } from '../src/routes/clips.js';

const databaseUrl = safeTestDatabaseUrl();
const skip = !databaseUrl;
let client: pg.Client;
let world: ExportWorld;
let scratch: string;
let counter = 0;

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  scratch = await mkdtemp(join(tmpdir(), 'deft-export-voice-'));
  await mkdir(join(scratch, 'uploads'));
  world = await seedExportWorld(client, join(scratch, 'uploads'));
});
after(async () => {
  if (skip) return;
  if (world) await dropExportWorld(client, world);
  await client.end();
  await closeDb();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

async function runExport(options: Partial<ExportOptions> & Pick<ExportOptions, 'scope'>) {
  const { root, manifest } = await exportWorkspace({ databaseUrl: databaseUrl!, workspace: world.a.slug, outDir: join(scratch, `export-${++counter}`),
    uploadsDir: world.uploadsDir, singleWorkspaceDatabase: true, ...options, hooks: { sharedDatabase: () => false, ...options.hooks } });
  const read = async (path: string) => (await readFile(join(root, path))).toString('utf8');
  const rows = async (path: string) => (await read(path)).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
  const voices = new Map((await rows('data/voice_messages.jsonl')).map((row) => [row.id as string, row]));
  const names = Object.entries(world.a.clips);
  return { root, manifest, read, rows, voice: (key: string) => voices.get(world.a.clips[key]!), size: voices.size,
    held: names.filter(([, id]) => voices.has(id)).map(([key]) => key).sort() };
}
const member = (id: string) => ({ kind: 'member' as const, member: id });
const EVERYWHERE = ['general', 'recordingGone', 'stillWritingDown', 'thread'];

test('each export holds exactly the voice messages its person can play', { skip }, async () => {
  const { a } = world;
  const expected: Array<[string, string, string[]]> = [
    // They made the restricted task.
    ['the owner', a.owner, [...EVERYWHERE, 'onOpenTask', 'onProject', 'onRestrictedTask', 'privateOthers', 'publicUnjoined']],
    ['a member', a.member, [...EVERYWHERE, 'dmMemberOther', 'onOpenTask', 'onProject', 'privateWithMember', 'publicUnjoined']],
    ['who recorded them', a.other, [...EVERYWHERE, 'dmMemberOther', 'onOpenTask', 'onProject', 'onRestrictedTask', 'privateOthers', 'privateWithMember', 'publicUnjoined']],
  ];
  for (const [name, person, keys] of expected) assert.deepEqual((await runExport({ scope: member(person) })).held, [...keys].sort(), name);
  for (const person of [a.owner, a.member, a.other, a.guest, world.shared]) {
    const playable: string[] = [];
    for (const [key, id] of Object.entries(a.clips)) if (await canAccessClip({ id }, a.orgId, person, 'read')) playable.push(key);
    const exported = await runExport({ scope: member(person) });
    assert.deepEqual(exported.held, playable.sort());
    assert.equal(exported.size, playable.length, 'and no other');
    assert.ok(!exported.held.some((key) => key.toLowerCase().includes('deleted')));
  }
  const whole = await runExport({ scope: { kind: 'workspace' } });
  // The recording made on a task that was deleted stays, and names no task.
  assert.deepEqual(whole.held, Object.keys(a.clips).filter((key) => !['deleted', 'onDeletedMessage'].includes(key)).sort());
  assert.equal(whole.voice('onDeletedTask')!.task_id, null);
});

test('the recording and the text are in the archive, and a missing recording is named', { skip }, async () => {
  const { a } = world;
  const whole = await runExport({ scope: { kind: 'workspace' } });
  const { created_at: createdAt, ...row } = whole.voice('general')!;
  const bytes = 'recording general';
  assert.ok(Date.parse(createdAt));
  assert.deepEqual(row, {
    id: a.clips.general, message_id: a.messages['voice-general'], space_id: a.spaces.general, task_id: null, project_id: null, user_id: a.other,
    duration_s: 65, mime_type: 'audio/webm', transcript: 'spoken general <b>',
    segments: [{ start: 0, end: 65, text: 'spoken general <b>', speaker: 'Speaker' }],
    summary: { tldr: 'about general', decisions: [], actions: ['an action'], blockers: [] },
    size_bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), included: true,
    archive_path: `attachments/${a.clips.general}/voice-message.webm`,
  });
  assert.equal(await whole.read(row.archive_path), bytes);
  assert.ok((await whole.read('SHA256SUMS')).includes(`${row.sha256}  ${row.archive_path}\n`));
  assert.equal(whole.voice('thread')!.archive_path, `attachments/${a.clips.thread}/voice-message.mp4`);
  assert.equal(whole.voice('onOpenTask')!.task_id, a.tasks.open);
  assert.equal(whole.voice('onProject')!.project_id, a.projects.live);
  // Not written down yet, and with no size recorded: the recording is there all the same.
  const early = whole.voice('stillWritingDown')!;
  assert.deepEqual([early.transcript, early.segments, early.summary, early.duration_s, early.size_bytes, early.included], [null, null, null, null, null, true]);

  const gone = whole.voice('recordingGone')!;
  assert.deepEqual([gone.included, gone.archive_path, gone.sha256, gone.transcript], [false, null, null, 'spoken recordingGone <b>']);
  const omitted = (await whole.rows('omissions.jsonl')).filter((entry) => entry.kind === 'voice message');
  assert.deepEqual(omitted.map((entry) => entry.id), [a.clips.recordingGone]);
  assert.match(omitted[0]!.reason, /missing/);
  const included = [...await whole.rows('data/files.jsonl'), ...await whole.rows('data/voice_messages.jsonl')].filter((entry) => entry.included);
  assert.equal(whole.manifest.attachments.files_copied, included.length);
  assert.ok(whole.manifest.datasets.some((dataset) => dataset.path === 'data/voice_messages.jsonl'));
});

test('a readable conversation has the text and the recording where Deft shows the player', { skip }, async () => {
  const { a } = world;
  const block = (html: string, key: string) => html.split('<div class="message').find((part) => part.includes(`id="m-${a.messages[`voice-${key}`]}"`))!;
  const page = await (await runExport({ scope: { kind: 'workspace' } })).read(`conversations/${a.spaces.general}.html`);
  assert.ok(!page.includes('[[clip:'));
  const general = block(page, 'general');
  assert.ok(general.includes('Voice message, 1:05'));
  assert.ok(general.includes(`href="../attachments/${a.clips.general}/voice-message.webm"`));
  assert.ok(general.includes('spoken general &lt;b&gt;'));
  assert.match(block(page, 'recordingGone'), /recording not included; see omissions[^]*spoken recordingGone/);
  assert.match(block(page, 'stillWritingDown'), /Voice message · <a /);
  // The voice message was deleted and its message was not.
  assert.match(block(page, 'deleted'), /Voice message \(not in this export\)/);
  assert.ok(!page.includes('spoken deleted'));
});

test('text that only looks like a voice message stays as it was written, and odd stored details are left out', { skip }, async () => {
  const { a } = world;
  const id = a.messages['voice-general'];
  const before = (await client.query('SELECT content FROM messages WHERE id = $1', [id])).rows[0].content as string;
  const clip = (await client.query('SELECT segments, summary, space_id FROM clips WHERE id = $1', [a.clips.general])).rows[0];
  try {
    await client.query(`UPDATE messages SET content = 'Deft writes [[clip:example:ready]] for ' || content WHERE id = $1`, [id]);
    await client.query(`UPDATE clips SET segments = '[{"start":{"private":1},"end":2,"text":"a","speaker":{"private":6},"private":3}]', space_id = $2,
      summary = '{"tldr":{"private":7},"decisions":"none","actions":["one",{"private":4},2],"private":5}' WHERE id = $1`, [a.clips.general, a.spaces.privateOthers]);
    const own = await runExport({ scope: member(a.member) });
    assert.ok((await own.read(`conversations/${a.spaces.general}.html`)).includes('Deft writes [[clip:example:ready]] for </div>'));
    const row = own.voice('general')!;
    assert.deepEqual(row.segments, [{ start: null, end: 2, text: 'a', speaker: null }]);
    assert.deepEqual(row.summary, { tldr: null, decisions: [], actions: ['one'], blockers: [] });
    assert.equal(row.space_id, null, 'a room they are not in');
  } finally {
    await client.query('UPDATE messages SET content = $2 WHERE id = $1', [id, before]);
    await client.query('UPDATE clips SET segments = $2, summary = $3, space_id = $4 WHERE id = $1', [a.clips.general, JSON.stringify(clip.segments), JSON.stringify(clip.summary), clip.space_id]);
  }
});

test('without the files, as in a person’s own download, the text is there and each recording is named', { skip }, async () => {
  const own = await runExport({ scope: member(world.a.member), singleWorkspaceDatabase: false, filesLeftOutReason: 'Files are left out here.' });
  assert.ok(own.held.includes('general'));
  const row = own.voice('general')!;
  assert.deepEqual([row.included, row.archive_path, row.transcript], [false, null, 'spoken general <b>']);
  assert.equal(existsSync(join(own.root, 'attachments', row.id)), false);
  assert.equal((await own.rows('omissions.jsonl')).find((entry) => entry.id === row.id)!.reason, 'Files are left out here.');
  assert.ok((await own.read(`conversations/${world.a.spaces.general}.html`)).includes('spoken general &lt;b&gt;'));
});

test('a recording that is still in the older uploads folder is found there', { skip }, async () => {
  const file = `${world.a.clips.general}.webm`;
  const older = join(scratch, 'older');
  await mkdir(join(older, 'clips'), { recursive: true });
  await rename(join(world.uploadsDir, 'clips', file), join(older, 'clips', file));
  try {
    assert.equal((await runExport({ scope: { kind: 'workspace' } })).voice('general')!.included, false);
    const found = await runExport({ scope: { kind: 'workspace' }, previousUploadsDir: older });
    assert.equal(await found.read(found.voice('general')!.archive_path), 'recording general');
    assert.equal(found.voice('thread')!.included, true);
    // A server without the older folder.
    assert.equal((await runExport({ scope: { kind: 'workspace' }, previousUploadsDir: join(scratch, 'none') })).voice('thread')!.included, true);
  } finally {
    await rename(join(older, 'clips', file), join(world.uploadsDir, 'clips', file));
  }
});
