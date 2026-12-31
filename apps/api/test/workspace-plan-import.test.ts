import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { strToU8, zipSync } from 'fflate';
import { executeAction } from '../src/lib/agent-actions.js';
import { parseCsv } from '../src/lib/module-csv-import.js';
import { workspacePlanImport } from '../src/lib/mcp-tools/workspace-plan-import.js';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import {
  compileMessageWorkspacePlanImport,
  parseWorkspacePlanTable,
  parseWorkspacePlanXlsx,
  sanitizeWorkspacePlanImportParams,
  WORKSPACE_PLAN_IMPORT_ACTION,
} from '../src/lib/workspace-plan-import.js';

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let orgId = '';
let humanUserId = '';
let agentUserId = '';
let guestUserId = '';
let employeeId = '';
let spaceId = '';
let messageId = '';
let fileId = '';
let existingProjectId = '';

async function withClient<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

function toolPayload(result: ToolResult): any {
  return JSON.parse(result.content[0]?.text ?? 'null');
}

function employeeContext(): ToolContext {
  return {
    org_id: orgId,
    employee_id: employeeId,
    employee_slug: `plan-import-agent-${suffix}`,
    trust_level: 'autonomous',
  };
}

function xlsxBytes(options: { formula?: boolean } = {}): Uint8Array {
  const cell = (reference: string, value: string) =>
    `<c r="${reference}" t="inlineStr"><is><t>${value}</t></is></c>`;
  const taskCell = options.formula
    ? '<c r="C2"><f>CONCAT("Ship", " launch")</f><v>Ship launch</v></c>'
    : cell('C2', 'Ship launch');
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1">${cell('A1', 'Project')}${cell('B1', 'Project Prefix')}${cell('C1', 'Task')}${cell('D1', 'Priority')}</row>
      <row r="2">${cell('A2', 'Mobile Launch')}${cell('B2', 'MOB')}${taskCell}${cell('D2', 'high')}</row>
    </sheetData></worksheet>`;
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
        <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
      </Types>`),
    '_rels/.rels': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
      </Relationships>`),
    'xl/workbook.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
      <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <sheets><sheet name="Plan" sheetId="1" r:id="rId1"/></sheets>
      </workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`),
    'xl/worksheets/sheet1.xml': strToU8(sheet),
  };
  return zipSync(files, { level: 6 });
}

before(async () => {
  const csv = [
    'Project,Project Prefix,Project Description,Task,Task Description,Priority,Assignee,Due Date',
    'Existing Plan,EX,Existing work,Audit launch plan,Check scope,high,Plan Human,2026-09-01',
    'New Launch,LNCH,Launch workspace,Prepare launch,Create the checklist,p2,Plan Human,2026-09-02',
    'New Launch,LNCH,Launch workspace,Ship launch,Release after review,urgent,,2026-09-05',
  ].join('\n');
  await withClient(async (client) => {
    const org = await client.query<{ id: string }>(
      `INSERT INTO orgs (id, name, slug) VALUES (gen_random_uuid()::text, 'Workspace plan import', $1) RETURNING id`,
      [`workspace-plan-import-${suffix}`],
    );
    orgId = org.rows[0]!.id;
    const users = await client.query<{ id: string; name: string }>(
      `INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES
        (gen_random_uuid()::text, $1, 'Plan Human', 'human', false, true),
        (gen_random_uuid()::text, $2, 'Plan Agent', 'agent', true, true),
        (gen_random_uuid()::text, $3, 'Plan Guest', 'human', false, true)
       RETURNING id, name`,
      [`plan-human-${suffix}@test.local`, `plan-agent-${suffix}@test.local`, `plan-guest-${suffix}@test.local`],
    );
    humanUserId = users.rows.find((row) => row.name === 'Plan Human')!.id;
    agentUserId = users.rows.find((row) => row.name === 'Plan Agent')!.id;
    guestUserId = users.rows.find((row) => row.name === 'Plan Guest')!.id;
    await client.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES
        (gen_random_uuid()::text, $1, $2, 'owner', true),
        (gen_random_uuid()::text, $1, $3, 'member', true),
        (gen_random_uuid()::text, $1, $4, 'guest', true)`,
      [orgId, humanUserId, agentUserId, guestUserId],
    );
    const space = await client.query<{ id: string }>(
      `INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (gen_random_uuid()::text, $1, $2, 'public', $3) RETURNING id`,
      [orgId, `workspace-plan-${suffix}`, humanUserId],
    );
    spaceId = space.rows[0]!.id;
    await client.query(
      `INSERT INTO space_members (id, space_id, user_id) VALUES
        (gen_random_uuid()::text, $1, $2), (gen_random_uuid()::text, $1, $3)`,
      [spaceId, humanUserId, agentUserId],
    );
    const project = await client.query<{ id: string }>(
      `INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter)
       VALUES (gen_random_uuid()::text, $1, 'Existing Plan', 'EX', $2, 0) RETURNING id`,
      [orgId, humanUserId],
    );
    existingProjectId = project.rows[0]!.id;
    const employee = await client.query<{ id: string }>(
      `INSERT INTO agent_employees (
         id, org_id, user_id, name, slug, role, system_prompt, project_ids,
         trust_level, max_daily_actions, created_by, is_active, is_byoa
       ) VALUES (
         gen_random_uuid()::text, $1, $2, 'Plan Agent', $3, 'project_manager',
         'test', ARRAY[]::text[], 'autonomous', 50, $4, true, true
       ) RETURNING id`,
      [orgId, agentUserId, `plan-import-agent-${suffix}`, humanUserId],
    );
    employeeId = employee.rows[0]!.id;
    const message = await client.query<{ id: string }>(
      `INSERT INTO messages (id, org_id, space_id, user_id, content)
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'Import this spreadsheet into projects and tasks') RETURNING id`,
      [orgId, spaceId, humanUserId],
    );
    messageId = message.rows[0]!.id;
    const file = await client.query<{ id: string }>(
      `INSERT INTO files (
         id, org_id, uploaded_by, filename, mime_type, detected_mime_type,
         size_bytes, storage_key, attachment_kind, processing_status,
         content_sha256, processed_at
       ) VALUES (
         gen_random_uuid()::text, $1, $2, 'workspace-plan.csv', 'text/csv', 'text/csv',
         $3, $4, 'spreadsheet', 'ready', $5, now()
       ) RETURNING id`,
      [orgId, humanUserId, Buffer.byteLength(csv), `${randomUUID()}-workspace-plan.csv`, `sha256:${'c'.repeat(64)}`],
    );
    fileId = file.rows[0]!.id;
    await client.query(
      `INSERT INTO message_attachments (org_id, message_id, file_id, position) VALUES ($1, $2, $3, 0)`,
      [orgId, messageId, fileId],
    );
    await client.query(
      `INSERT INTO attachment_derivatives (org_id, file_id, kind, mime_type, content, size_bytes)
       VALUES ($1, $2, 'text', 'text/plain', $3, $4)`,
      [orgId, fileId, csv, Buffer.byteLength(csv)],
    );
  });
});

after(async () => {
  if (!orgId) return;
  await withClient(async (client) => {
    await client.query(`DELETE FROM action_receipts WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM task_activity WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM tasks WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM agent_actions WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM attachment_derivatives WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM message_attachments WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM files WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM messages WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM agent_employees WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM space_members WHERE space_id = $1`, [spaceId]);
    await client.query(`DELETE FROM spaces WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM projects WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM org_members WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [[humanUserId, agentUserId, guestUserId]]);
    await client.query(`DELETE FROM orgs WHERE id = $1`, [orgId]);
  });
});

test('workspace-plan table parser maps common headers and rejects formula-like cells', () => {
  const parsed = parseWorkspacePlanTable(parseCsv([
    'Project,Prefix,Task,Priority,Owner,Start Date,Due Date,Estimate',
    'Apollo,APL,Design launch,high,Ada,2026-09-01,2026-09-04,2d',
  ].join('\n')));
  assert.equal(parsed.rows[0]?.projectName, 'Apollo');
  assert.equal(parsed.rows[0]?.priority, 'p1');
  assert.equal(parsed.rows[0]?.estimation, '2d');
  assert.throws(() => parseWorkspacePlanTable(parseCsv([
    'Project,Task',
    'Apollo,"=HYPERLINK(""https://attacker.test"",""click"")"',
  ].join('\n'))), /formulas are not imported/);
});

test('XLSX plan parsing is bounded, selects Plan, and rejects formulas', async () => {
  const parsed = await parseWorkspacePlanXlsx(xlsxBytes());
  assert.equal(parsed.sheetName, 'Plan');
  assert.equal(parsed.rows[0]?.projectName, 'Mobile Launch');
  assert.equal(parsed.rows[0]?.taskTitle, 'Ship launch');
  assert.equal(parsed.rows[0]?.priority, 'p1');
  await assert.rejects(parseWorkspacePlanXlsx(xlsxBytes({ formula: true })), /formulas are not imported/);
});

test('Hermes queues one replay-safe full-review preview and project-scoped employees cannot expand scope', async () => {
  const first = await workspacePlanImport({
    caller_employee_slug: employeeContext().employee_slug,
    message_id: messageId,
    attachment_id: fileId,
  }, employeeContext());
  assert.equal(first.isError, false, first.content[0]?.text);
  const firstBody = toolPayload(first);
  assert.equal(firstBody.status, 'pending');
  assert.match(firstBody.message, /No project or task has been created yet/);
  assert.equal(firstBody.preview.projects.length, 2);
  assert.equal(firstBody.preview.projects.reduce((count: number, project: any) => count + project.task_count, 0), 3);

  const replay = await workspacePlanImport({
    caller_employee_slug: employeeContext().employee_slug,
    message_id: messageId,
    attachment_id: fileId,
  }, employeeContext());
  const replayBody = toolPayload(replay);
  assert.equal(replayBody.action_id, firstBody.action_id);
  assert.equal(replayBody.idempotent, true);

  const beforeCounts = await withClient(async (client) => (await client.query<{ projects: number; tasks: number }>(
    `SELECT
       (SELECT count(*)::int FROM projects WHERE org_id = $1) AS projects,
       (SELECT count(*)::int FROM tasks WHERE org_id = $1) AS tasks`,
    [orgId],
  )).rows[0]!);
  assert.deepEqual(beforeCounts, { projects: 1, tasks: 0 });

  await withClient((client) => client.query(
    `UPDATE agent_employees SET project_ids = ARRAY[$2]::text[] WHERE id = $1`,
    [employeeId, existingProjectId],
  ));
  const restricted = await compileMessageWorkspacePlanImport({
    orgId,
    actorUserId: agentUserId,
    messageId,
    attachmentId: fileId,
    promptContent: 'Import this project and task plan',
    employeeId,
    force: true,
  });
  assert.match(restricted?.clarification ?? '', /cannot create projects outside its boundary/);

  // A project that it does not work in is told like one that nobody has: open, archived, or one of two of a name.
  const read = async (text: string, prefix: string, projectIds: string[]) => {
    await withClient(async (client) => {
      await client.query('UPDATE attachment_derivatives SET content = $2 WHERE file_id = $1', [fileId, `Project,Project Prefix,Task\n${text},${prefix},Audit launch plan`]);
      await client.query('UPDATE agent_employees SET project_ids = $2::text[] WHERE id = $1', [employeeId, projectIds]);
    });
    return compileMessageWorkspacePlanImport({ orgId, actorUserId: agentUserId, messageId, attachmentId: fileId,
      promptContent: 'Import this project and task plan', employeeId, force: true });
  };
  const told = async (name: string, prefix: string, projectIds: string[]) => {
    const draft = await read(name, prefix, projectIds);
    return [draft?.actions.length, draft?.clarification?.replaceAll(name, 'NAME')];
  };
  const file = (await withClient((client) => client.query<{ content: string }>('SELECT content FROM attachment_derivatives WHERE file_id = $1', [fileId]))).rows[0]!.content;
  const twins: string[] = [];
  try {
    const nobody = await told('Nobody Has This', '', [randomUUID()]);
    assert.match(String(nobody[1]), /cannot create projects outside its boundary/);
    assert.deepEqual(await told('Existing Plan', '', [randomUUID()]), nobody);
    assert.deepEqual(await told('Existing Plan', 'EX', [randomUUID()]), nobody);
    await withClient((client) => client.query('UPDATE projects SET is_archived = true WHERE id = $1', [existingProjectId]));
    assert.deepEqual(await told('Existing Plan', '', [randomUUID()]), nobody);
    await withClient((client) => client.query('UPDATE projects SET is_archived = false WHERE id = $1', [existingProjectId]));
    twins.push((await withClient((client) => client.query<{ id: string }>(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter)
      VALUES (gen_random_uuid()::text, $1, 'Existing plan', 'TWO', $2, 0) RETURNING id`, [orgId, humanUserId]))).rows[0]!.id);
    assert.deepEqual(await told('Existing Plan', '', [randomUUID()]), nobody);
    // With one of the two it is asked which one is meant, and its prefix answers that.
    assert.match((await read('Existing Plan', '', [existingProjectId]))?.clarification ?? '', /ambiguous; use one active exact name and prefix/);
    assert.equal((await read('Existing Plan', 'EX', [existingProjectId]))?.actions.length, 1);
  } finally {
    await withClient(async (client) => {
      await client.query('UPDATE projects SET is_archived = false WHERE id = $1', [existingProjectId]);
      await client.query('DELETE FROM projects WHERE id = ANY($1)', [twins]);
      await client.query('UPDATE attachment_derivatives SET content = $2 WHERE file_id = $1', [fileId, file]);
    });
  }
  await withClient((client) => client.query(
    `UPDATE agent_employees SET project_ids = ARRAY[]::text[] WHERE id = $1`,
    [employeeId],
  ));
});

test('a plan that names one of two projects of one name says so, also when the agent works in only one of them', async () => {
  const content = (text: string) => withClient((client) => client.query('UPDATE attachment_derivatives SET content = $2 WHERE file_id = $1', [fileId, text]));
  const rows = (project: string, prefix: string) => `Project,Project Prefix,Task\n${project},${prefix},Audit launch plan`;
  const [other, before] = await withClient(async (client) => [
    (await client.query<{ id: string }>(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter)
      VALUES (gen_random_uuid()::text, $1, 'Existing plan', 'TWO', $2, 0) RETURNING id`, [orgId, humanUserId])).rows[0]!.id,
    (await client.query<{ content: string }>('SELECT content FROM attachment_derivatives WHERE file_id = $1', [fileId])).rows[0]!.content]);
  const ask = (scope: string) => compileMessageWorkspacePlanImport({
    orgId, actorUserId: humanUserId, messageId, attachmentId: fileId, promptContent: 'Import this project and task plan', force: true,
    // An agent with chosen projects is in the room; everybody there can open both.
    audience: { orgId, conversationId: spaceId, askerId: humanUserId, shared: true, readerIds: [humanUserId], narrowReaderIds: [], agentProjectScopes: [[scope]] },
  });
  try {
    await content(rows('Existing Plan', ''));
    for (const scope of [existingProjectId, other]) {
      const draft = await ask(scope);
      assert.deepEqual(draft?.actions, [], scope);
      assert.match(draft?.clarification ?? '', /ambiguous; use one active exact name and prefix/);
    }
    // Where an agent works in neither, no third one is made and nothing is said of the two.
    const neither = await ask(randomUUID());
    assert.deepEqual(neither?.actions, []);
    assert.match(neither?.clarification ?? '', /can't prepare this plan as it is/);
    await content(rows('Nobody has this', 'EX'));
    assert.match((await ask(randomUUID()))?.clarification ?? '', /can't prepare this plan as it is/);
    await content(rows('Nobody has this', ''));
    assert.equal((await ask(randomUUID()))?.actions.length, 1);
    // The prefix says which one is meant, and only that one is taken.
    await content(rows('Existing Plan', 'EX'));
    assert.equal((await ask(existingProjectId))?.actions.length, 1);
    assert.match((await ask(other))?.clarification ?? '', /ambiguous; use one active exact name and prefix/);
    // An archived one is not meant.
    await withClient((client) => client.query('UPDATE projects SET is_archived = true WHERE id = $1', [other]));
    await content(rows('Existing Plan', ''));
    assert.equal((await ask(existingProjectId))?.actions.length, 1);
  } finally {
    await content(before);
    await withClient((client) => client.query('DELETE FROM projects WHERE id = $1', [other]));
  }
});

/** Runs `work` with another table in the file, and puts the old one back. */
async function withRows(work: (content: (...rows: string[]) => Promise<unknown>) => Promise<void>): Promise<void> {
  const before = (await withClient((client) => client.query<{ content: string }>('SELECT content FROM attachment_derivatives WHERE file_id = $1', [fileId]))).rows[0]!.content;
  const write = (text: string) => withClient((client) => client.query('UPDATE attachment_derivatives SET content = $2 WHERE file_id = $1', [fileId, text]));
  try {
    await work((...rows) => write(['Project,Project Prefix,Task,Assignee', ...rows].join('\n')));
  } finally {
    await write(before);
  }
}

test('an agent makes no second project of a name, whoever reads along', async () => {
  const plan = async (readerIds: string[], narrowReaderIds: string[]) => {
    const result = await workspacePlanImport({ caller_employee_slug: employeeContext().employee_slug, message_id: messageId, attachment_id: fileId }, {
      ...employeeContext(),
      room: { lookups: 'members', audience: { orgId, conversationId: spaceId, askerId: agentUserId, shared: true, readerIds, narrowReaderIds, agentProjectScopes: [] } },
    });
    const text = result.content[0]?.text ?? '';
    return result.isError ? { refused: text } : { projects: JSON.parse(text).preview.projects as Array<{ prefix: string; create_project: boolean }>, summary: String(JSON.parse(text).summary) };
  };
  const withGuest = () => plan([agentUserId, guestUserId, humanUserId], [agentUserId, guestUserId]);
  const members = () => plan([agentUserId, humanUserId], [agentUserId]);
  await withRows(async (content) => {
    // The agent itself reads its answer too, and that hides nothing from the members it works with.
    await content('Existing Plan,,First step,');
    assert.deepEqual((await members()).projects?.map(({ prefix, create_project }) => [prefix, create_project]), [['EX', false]]);
    await content('Existing Plan,OTH,First step,');
    assert.match((await members()).refused ?? '', /prefix does not match existing project EX/);
    // Where a guest reads along, whatever is wrong is said in the same words.
    const said = new Set<string>();
    for (const row of ['Existing Plan,,First step,', 'Existing Plan,OTH,First step,', 'Existing Plan,EX,First step,', 'Another Name,EX,First step,', 'Another Name,ANO,First step,Nobody']) {
      await content(row);
      const { refused } = await withGuest();
      assert.ok(refused, row);
      said.add(refused);
    }
    assert.equal(said.size, 1);
    assert.match([...said][0]!, /can't be prepared in this conversation.*direct message/);
    // The same for a name that only an archived or a deleted project has.
    await content('Existing Plan,,First step,');
    for (const state of ['is_archived', 'is_deleted']) {
      await withClient((client) => client.query(`UPDATE projects SET ${state} = true WHERE id = $1`, [existingProjectId]));
      try {
        assert.deepEqual([(await withGuest()).refused], [...said], state);
      } finally {
        await withClient((client) => client.query(`UPDATE projects SET ${state} = false WHERE id = $1`, [existingProjectId]));
      }
    }
    // And beside another agent, though it sees the project too.
    const other = (await withClient((client) => client.query<{ id: string }>(`WITH person AS (
        INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES (gen_random_uuid()::text, $1, 'Other Agent', 'agent', true, true) RETURNING id
      ) INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, project_ids, trust_level, created_by, is_active, is_byoa)
      SELECT gen_random_uuid()::text, $2, id, 'Other Agent', $3, 'project_manager', 'test', ARRAY[]::text[], 'standard', $4, true, true FROM person
      RETURNING user_id AS id`, [`plan-other-${suffix}@test.local`, orgId, `plan-other-${suffix}`, humanUserId]))).rows[0]!.id;
    try {
      const beside = () => plan([agentUserId, other, humanUserId], [agentUserId, other]);
      assert.deepEqual((await beside()).projects?.map(({ prefix, create_project }) => [prefix, create_project]), [['EX', false]]);
      await content('Existing Plan,OTH,First step,');
      assert.deepEqual([(await beside()).refused], [...said]);
    } finally {
      await withClient(async (client) => {
        await client.query('DELETE FROM agent_employees WHERE user_id = $1', [other]);
        await client.query('DELETE FROM users WHERE id = $1', [other]);
      });
    }
    // A guest's own file makes no project, whether the name is taken or free, and they are not sent elsewhere for a reason.
    const from = (userId: string) => withClient((client) => client.query('UPDATE messages SET user_id = $2 WHERE id = $1', [messageId, userId]));
    try {
      await from(guestUserId);
      for (const row of ['Existing Plan,,First step,', 'Another Name,ANO,First step,']) {
        await content(row);
        assert.match((await withGuest()).refused ?? '', /can't be prepared in this conversation\.$/, row);
      }
    } finally {
      await from(humanUserId);
    }
    // A name and a prefix that nobody has are prepared there as everywhere.
    await content('Another Name,ANO,First step,');
    const prepared = await withGuest();
    assert.deepEqual(prepared.projects?.map(({ prefix, create_project }) => [prefix, create_project]), [['ANO', true]]);
    assert.match(prepared.summary ?? '', /1 task across 1 project from .+ for full review\.$/);
    assert.match((await members()).summary ?? '', /for full review, including 1 new project\.$/);
  });
});

/** Runs `work` with a way to approve a plan for a new project, and removes what came of it. */
async function withApproval(work: (approved: (row: string) => Promise<() => ReturnType<typeof executeAction>>, count: () => Promise<{ projects: number; tasks: number }>) => Promise<void>): Promise<void> {
  const rows = (text: string, values: unknown[]) => withClient((client) => client.query(text, values));
  const kept = (await rows('SELECT id FROM projects WHERE org_id = $1', [orgId])).rows.map(({ id }) => id);
  const count = async () => (await rows(`SELECT (SELECT count(*)::int FROM projects WHERE org_id = $1) AS projects,
    (SELECT count(*)::int FROM tasks WHERE org_id = $1) AS tasks`, [orgId])).rows[0]!;
  try {
    await withRows(async (content) => work(async (row) => {
      await content(row);
      const draft = await compileMessageWorkspacePlanImport({
        orgId, actorUserId: humanUserId, messageId, attachmentId: fileId, promptContent: 'Import this project and task plan', force: true,
      });
      const { params } = draft!.actions[0]!;
      const { id } = (await rows(`INSERT INTO agent_actions (id, org_id, user_id, source, action, params, approval_tier, approval_status, approved_at)
        VALUES (gen_random_uuid()::text, $1, $2, 'deterministic_workspace_plan_import', $3, $4::jsonb, 'full', 'approved', now()) RETURNING id`,
      [orgId, humanUserId, WORKSPACE_PLAN_IMPORT_ACTION, JSON.stringify(params)])).rows[0]!;
      return () => executeAction(id, WORKSPACE_PLAN_IMPORT_ACTION, params, orgId, humanUserId);
    }, count));
  } finally {
    for (const table of ['task_activity', 'tasks']) {
      const task = table === 'tasks' ? 'id' : 'task_id';
      await rows(`DELETE FROM ${table} WHERE ${task} IN (SELECT id FROM tasks WHERE org_id = $1 AND NOT project_id = ANY($2))`, [orgId, kept]);
    }
    await rows('DELETE FROM projects WHERE org_id = $1 AND NOT id = ANY($2)', [orgId, kept]);
  }
}

test('a prepared project whose name was taken meanwhile is not made', async () => {
  await withApproval(async (approved, count) => {
    const approve = await approved('Taken Later,TKN,First step,');
    await withClient((client) => client.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter)
      VALUES (gen_random_uuid()::text, $1, 'taken LATER', 'LTR', $2, 0)`, [orgId, humanUserId]));
    const before = await count();
    const executed = await approve();
    assert.deepEqual(await count(), before);
    assert.equal(executed.success, false);
    assert.match(executed.error ?? '', /name 'Taken Later' is no longer available/);
  });
});

test('two plans for one new name, approved at the same moment, make one project', async () => {
  await withApproval(async (approved, count) => {
    const plans = [await approved('At Once,ONE,First step,'), await approved('At Once,TWO,First step,')];
    const before = await count();
    const results = await withClient(async (client) => {
      // Holds back every new project until both approvals have come as far as they can.
      await client.query('BEGIN');
      await client.query('LOCK TABLE projects IN SHARE ROW EXCLUSIVE MODE');
      const running = Promise.all(plans.map((approve) => approve()));
      for (const end = Date.now() + 20_000; ;) {
        await client.query('SELECT pg_stat_clear_snapshot()');
        // Those that wait for this connection, or for one that does.
        const { rows: [waiting] } = await client.query<{ count: number }>(`WITH RECURSIVE held(pid) AS (
            SELECT pg_backend_pid() UNION SELECT behind.pid FROM held JOIN pg_stat_activity behind ON held.pid = ANY(pg_blocking_pids(behind.pid))
          ) SELECT count(*)::int - 1 AS count FROM held`);
        if (waiting!.count >= plans.length) break;
        assert.ok(Date.now() < end, 'both approvals wait');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await client.query('COMMIT');
      return running;
    });
    assert.deepEqual(results.map(({ success }) => success).sort(), [false, true]);
    assert.match(results.find(({ success }) => !success)!.error ?? '', /name 'At Once' is no longer available/);
    assert.deepEqual(await count(), { projects: before.projects + 1, tasks: before.tasks + 1 });
  });
});

test('a plan for a project that exists says of it only what the file says', async () => {
  const run = (text: string, values: unknown[]) => withClient((client) => client.query(text, values));
  const before = (await withClient((client) => client.query<{ content: string }>('SELECT content FROM attachment_derivatives WHERE file_id = $1', [fileId]))).rows[0]!.content;
  const told = async (content: string) => {
    await run('UPDATE attachment_derivatives SET content = $2 WHERE file_id = $1', [fileId, content]);
    const draft = await compileMessageWorkspacePlanImport({
      orgId, actorUserId: humanUserId, messageId, attachmentId: fileId, promptContent: 'Import this project and task plan', force: true,
    });
    assert.equal(draft?.clarification, undefined);
    const { params } = draft!.actions[0]!;
    const [project] = params.projects as Array<{ id: string; create_project: boolean; description: string | null }>;
    assert.deepEqual([project!.id, project!.create_project], [existingProjectId, false]);
    assert.ok(!JSON.stringify([params, sanitizeWorkspacePlanImportParams(params)]).includes('What the project is about'));
    return project!.description;
  };
  await run('UPDATE projects SET description = $2 WHERE id = $1', [existingProjectId, 'What the project is about']);
  try {
    assert.equal(await told('Project,Project Prefix,Task\nExisting Plan,EX,Audit launch plan'), null);
    assert.equal(await told('Project,Project Prefix,Project Description,Task\nExisting Plan,EX,Words of the file,Audit launch plan'), 'Words of the file');
  } finally {
    await run('UPDATE attachment_derivatives SET content = $2 WHERE file_id = $1', [fileId, before]);
    await run('UPDATE projects SET description = NULL WHERE id = $1', [existingProjectId]);
  }
});

test('Defty preview writes nothing before approval and approved execution is atomic and replay-safe', async () => {
  const draft = await compileMessageWorkspacePlanImport({
    orgId,
    actorUserId: humanUserId,
    messageId,
    attachmentId: fileId,
    promptContent: 'Set up the projects and tasks from this spreadsheet',
  });
  assert.equal(draft?.clarification, undefined);
  assert.equal(draft?.actions.length, 1);
  assert.equal(draft?.actions[0]?.action, WORKSPACE_PLAN_IMPORT_ACTION);
  assert.equal(draft?.actions[0]?.approval_tier, 'full');
  const proposal = draft!.actions[0]!;
  assert.match(String(proposal.params.preview_digest), /^sha256:[a-f0-9]{64}$/);
  const [actionId] = await withClient(async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO agent_actions (
         id, org_id, user_id, source, action, params, approval_tier, approval_status
       ) VALUES (gen_random_uuid()::text, $1, $2, 'deterministic_workspace_plan_import', $3, $4::jsonb, 'full', 'pending')
       RETURNING id`,
      [orgId, humanUserId, WORKSPACE_PLAN_IMPORT_ACTION, JSON.stringify(proposal.params)],
    );
    return [inserted.rows[0]!.id];
  });
  const stillEmpty = await withClient(async (client) => (await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM tasks WHERE org_id = $1`,
    [orgId],
  )).rows[0]!.count);
  assert.equal(stillEmpty, 0);

  await withClient((client) => client.query(
    `UPDATE agent_actions SET approval_status = 'approved', approved_at = now() WHERE id = $1`,
    [actionId],
  ));
  const executed = await executeAction(
    actionId,
    WORKSPACE_PLAN_IMPORT_ACTION,
    proposal.params,
    orgId,
    humanUserId,
  );
  assert.equal(executed.success, true, executed.error);
  assert.equal(executed.result.replayed, false);
  assert.equal(executed.result.projects.length, 2);
  assert.equal(executed.result.tasks.length, 3);

  const committed = await withClient(async (client) => (await client.query<{
    projects: number;
    tasks: number;
    activities: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM projects WHERE org_id = $1) AS projects,
       (SELECT count(*)::int FROM tasks WHERE org_id = $1) AS tasks,
       (SELECT count(*)::int FROM task_activity WHERE org_id = $1 AND agent_action_id = $2) AS activities`,
    [orgId, actionId],
  )).rows[0]!);
  assert.deepEqual(committed, { projects: 2, tasks: 3, activities: 3 });
  const places = await withClient(async (client) => (await client.query<{ title: string; sort_order: number }>(
    `SELECT title, sort_order FROM tasks WHERE org_id = $1 ORDER BY project_id = $2 DESC, number`,
    [orgId, existingProjectId],
  )).rows.map((task) => [task.title, task.sort_order]));
  assert.deepEqual(places, [['Audit launch plan', 1], ['Prepare launch', 1], ['Ship launch', 2]]);

  const replay = await executeAction(
    actionId,
    WORKSPACE_PLAN_IMPORT_ACTION,
    proposal.params,
    orgId,
    humanUserId,
  );
  assert.equal(replay.success, true, replay.error);
  assert.equal(replay.result.replayed, true);
  const finalTasks = await withClient(async (client) => (await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM tasks WHERE org_id = $1`,
    [orgId],
  )).rows[0]!.count);
  assert.equal(finalTasks, 3);
});
