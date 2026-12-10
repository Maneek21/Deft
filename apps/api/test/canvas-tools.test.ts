/**
 * Block 2.3 — canvas agent tools tests, since canvases became documents (F15)
 * and since write_canvas was retired (Connected Documents A1).
 *
 * Run: pnpm --filter @deft/api test test/canvas-tools.test.ts
 *
 * The notes move (F14) made each chat canvas with content a document shared
 * with its chat ("can edit") and mapped it in note_document_map; empty ones
 * were dropped. read_canvas reads that document, as the asker can open it,
 * and returns its id. write_canvas wrote it without asking where the edit
 * lands, so it skipped the person's agent edit setting: it is retired, every
 * path refuses it before reading the room or the document, and the refusal
 * points to edit_document, which follows the setting.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { closeDb } from '../src/lib/db.js';
import { executeAction, executeActionDirect } from '../src/lib/agent-actions.js';
import { getActionCompilerTools } from '../src/lib/agent-action-proposals.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { ACTION_TOOLS, AGENT_TOOLS } from '../src/lib/agent-tools.js';
import { ensureDeftyMembership } from '../src/lib/ensure-defty-membership.js';
import { WRITE_CANVAS_RETIRED_ERROR } from '../src/lib/legacy-notes.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// Reads load the document without a live server.
process.env.DEFT_DOCUMENTS_LIVE ??= 'off';

/** The refusal, word for word (A1). */
const RETIRED = 'write_canvas is retired. To change a chat\'s canvas, read it with read_canvas and edit its document with edit_document.';

const skip = !safeTestDatabaseUrl();
let fx: DrivesFixture;
let user: string;
let canvasSpace: string;
let canvasSpaceName: string;
let emptySpaceName: string;
let otherSpaceName: string;
let documentId: string;
/** member2's own My drive, where the moved canvases live. */
let member2Drive: string;
const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('canvas-tools');
  user = fx.people.member;
  await ensureDeftyMembership(fx.orgId);
  canvasSpace = fx.spaces.team;
  canvasSpaceName = (await fx.client.query('SELECT name FROM spaces WHERE id = $1', [canvasSpace])).rows[0].name;
  // A room of member2's alone: the member isn't in it.
  otherSpaceName = (await fx.client.query('SELECT name FROM spaces WHERE id = $1', [fx.spaces.other])).rows[0].name;
  emptySpaceName = `canvas-empty-${randomUUID().slice(0, 8)}`;
  const emptySpace = randomUUID();
  await fx.client.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'public', $4)`, [emptySpace, fx.orgId, emptySpaceName, user]);
  await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), emptySpace, user]);
  // The team chat's canvas, as the move leaves it.
  const canvasId = randomUUID();
  await fx.client.query(`INSERT INTO canvases (id, org_id, space_id, title, content) VALUES ($1, $2, $3, 'Canvas', $4::jsonb)`,
    [canvasId, fx.orgId, canvasSpace, JSON.stringify(doc('legacy canvas words'))]);
  member2Drive = await fx.insertDrive({ kind: 'personal', ownerUserId: fx.people.member2, name: 'My drive' });
  documentId = await fx.insertDocument({ driveId: member2Drive, title: 'Team canvas', json: doc('moved canvas words') });
  await fx.share(documentId, { space: canvasSpace }, 'edit');
  await fx.client.query(`INSERT INTO note_document_map (id, org_id, source_type, source_id, target_type, target_id)
    VALUES ($1, $2, 'canvas', $3, 'document', $4)`, [randomUUID(), fx.orgId, canvasId, documentId]);
});

after(async () => {
  if (skip) return;
  if (fx) {
    for (const table of ['action_receipts', 'agent_action_approvers']) {
      await fx.client.query(`DELETE FROM ${table} WHERE action_id IN (SELECT id FROM agent_actions WHERE org_id = $1)`, [fx.orgId]).catch(() => {});
    }
    await fx.client.query('DELETE FROM agent_actions WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM canvases WHERE org_id = $1', [fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

const run = (action: string, params: Record<string, unknown>, tier: 'auto' | 'quick' = 'quick') =>
  executeActionDirect(action, params, fx.orgId, user, null, tier);

/** What a write_canvas could change: its rows, the canvases, and the canvas document with its versions. */
async function canvasState() {
  const q = async (text: string, params: unknown[]) => (await fx.client.query(text, params)).rows[0];
  return {
    actions: (await q(`SELECT count(*)::int AS n FROM agent_actions WHERE org_id = $1 AND action = 'write_canvas'`, [fx.orgId])).n,
    canvases: (await q('SELECT count(*)::int AS n FROM canvases WHERE org_id = $1', [fx.orgId])).n,
    document: await q('SELECT title, content_text, revision, updated_at FROM documents WHERE id = $1', [documentId]),
    versions: (await q('SELECT count(*)::int AS n FROM document_versions WHERE document_id = $1', [documentId])).n,
  };
}

test('write_canvas is not in AGENT_TOOLS or ACTION_TOOLS, and every ACTION_TOOLS entry still has a compiler tool', () => {
  assert.equal(AGENT_TOOLS.some((tool) => tool.name === 'write_canvas'), false, 'the model is not offered write_canvas');
  assert.equal(ACTION_TOOLS.has('write_canvas'), false, 'write_canvas is not a registered action');
  const compiler = new Set(getActionCompilerTools().map((tool) => tool.name));
  for (const action of ACTION_TOOLS) assert.ok(compiler.has(action), `compiler is missing registered action tool ${action}`);
  assert.equal(compiler.has('write_canvas'), false);
  // read_canvas stays, a read: it returns the canvas document's id, which edit_document takes.
  assert.ok(AGENT_TOOLS.some((tool) => tool.name === 'read_canvas'));
  assert.equal(ACTION_TOOLS.has('read_canvas'), false);
  assert.ok(AGENT_TOOLS.some((tool) => tool.name === 'edit_document'));
  assert.equal(WRITE_CANVAS_RETIRED_ERROR, RETIRED);
});

test('read_canvas returns exists=false for a space with no canvas', { skip }, async () => {
  const r = await run('read_canvas', { space_name: emptySpaceName }, 'auto');
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.result.exists, false);
});

test('read_canvas still returns the canvas document\'s id, through the live tool and the executor', { skip }, async () => {
  const live = await executeToolCall('read_canvas', { space_name: canvasSpaceName }, fx.orgId, user);
  const executed = await run('read_canvas', { space_name: canvasSpaceName }, 'auto');
  assert.equal(executed.success, true, JSON.stringify(executed));
  for (const [where, result] of [['executeToolCall', live.result], ['executeAction', executed.result]] as const) {
    assert.equal(result.exists, true, `${where}: ${JSON.stringify(result)}`);
    assert.equal(result.canvas.id, documentId, where);
    assert.equal(result.canvas.document_id, documentId, where);
    assert.equal(result.canvas.url, `/d/${documentId}`, where);
    assert.equal(result.canvas.title, 'Team canvas', where);
    assert.equal(result.canvas.content.trim(), 'moved canvas words', where);
  }
});

test('read_canvas gives a member of the room who can\'t open its canvas document exists=false, never its title', { skip }, async () => {
  // A room of the member's whose canvas document is in member2's own My drive, shared with no one.
  const room = randomUUID();
  const roomName = `canvas-closed-${randomUUID().slice(0, 8)}`;
  await fx.client.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)`, [room, fx.orgId, roomName, fx.people.member2]);
  for (const member of [user, fx.people.member2]) {
    await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), room, member]);
  }
  const canvasId = randomUUID();
  await fx.client.query(`INSERT INTO canvases (id, org_id, space_id, title, content) VALUES ($1, $2, $3, 'Canvas', NULL)`, [canvasId, fx.orgId, room]);
  const closedTitle = `Closed canvas ${randomUUID().slice(0, 8)}`;
  const closed = await fx.insertDocument({ driveId: member2Drive, title: closedTitle, json: doc('closed canvas words') });
  await fx.client.query(`INSERT INTO note_document_map (id, org_id, source_type, source_id, target_type, target_id)
    VALUES ($1, $2, 'canvas', $3, 'document', $4)`, [randomUUID(), fx.orgId, canvasId, closed]);

  const live = await executeToolCall('read_canvas', { space_name: roomName }, fx.orgId, user);
  const executed = await run('read_canvas', { space_name: roomName }, 'auto');
  for (const [where, result] of [['executeToolCall', live.result], ['executeAction', executed.result]] as const) {
    assert.equal(result.exists, false, `${where}: ${JSON.stringify(result)}`);
    assert.equal(result.canvas, null, where);
    for (const hidden of [closedTitle, closed, 'closed canvas words']) {
      assert.ok(!JSON.stringify(result).includes(hidden), `${where} shows no ${hidden}`);
    }
  }
  // Its owner, in the same room, gets it.
  const owner = await executeToolCall('read_canvas', { space_name: roomName }, fx.orgId, fx.people.member2);
  assert.equal(owner.result.canvas?.id, closed, JSON.stringify(owner.result));
});

test('executeAction and executeActionDirect refuse write_canvas before reading the space: one answer for every room, nothing queued, nothing written', { skip }, async () => {
  const before = await canvasState();
  // Each would be answered differently by a read of the room or the document:
  // a canvas the asker can edit, a chat with none, a room they aren't in, no
  // such room, a malformed target, and a call with no content.
  const cases: Array<Record<string, unknown>> = [
    { space_name: canvasSpaceName, content: 'Hello canvas world', title: 'Updated title' },
    { space_name: emptySpaceName, content: 'Hello canvas world' },
    { space_name: otherSpaceName, content: 'x' },
    { space_name: `definitely-missing-${Date.now()}`, content: 'x' },
    { space_name: [canvasSpaceName], content: 'x' },
    { space_name: canvasSpaceName },
  ];
  for (const params of cases) {
    const approved = await executeAction(randomUUID(), 'write_canvas', { ...params }, fx.orgId, user);
    assert.deepEqual(approved, { success: false, result: null, error: RETIRED }, JSON.stringify(params));
    await assert.rejects(run('write_canvas', { ...params }), (error: unknown) => error instanceof Error && error.message === RETIRED,
      `executeActionDirect ${JSON.stringify(params)}`);
  }
  // Even on a drive that takes edits from agents, and on one that takes only suggestions.
  await fx.client.query('UPDATE drives SET agent_suggest_only = true WHERE id = (SELECT drive_id FROM documents WHERE id = $1)', [documentId]);
  try {
    const refused = await executeAction(randomUUID(), 'write_canvas', { space_name: canvasSpaceName, content: 'not allowed' }, fx.orgId, user);
    assert.equal(refused.error, RETIRED);
  } finally {
    await fx.client.query('UPDATE drives SET agent_suggest_only = false WHERE id = (SELECT drive_id FROM documents WHERE id = $1)', [documentId]);
  }
  assert.deepEqual(await canvasState(), before, 'no action row, no canvas, no write and no version');
});
