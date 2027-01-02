import { randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../src/lib/db.js';

type Role = 'owner' | 'admin' | 'member' | 'guest';

/** A throwaway workspace with people, agents, rooms, teams, tasks and documents, for the tests of who may ask an agent to work. */
export async function createAgentAccessWorkspace(label: string) {
  const orgId = randomUUID();
  const run = (query: SQL) => db.execute(query);
  await run(sql`INSERT INTO orgs (id, name, slug, timezone) VALUES (${orgId}, ${label}, ${`access-${orgId}`}, 'UTC')`);
  const userIds: string[] = [];

  async function person(name: string, role: Role = 'member') {
    const id = randomUUID();
    userIds.push(id);
    await run(sql`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES (${id}, ${`${id}@test.invalid`}, ${name}, 'human', false, true)`);
    await run(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${orgId}, ${id}, ${role}, true)`);
    return id;
  }

  /** An agent `createdBy` owns. `access` is its stored policy; leave it out for an agent from before policies. */
  async function agent(name: string, createdBy: string, access?: unknown) {
    const id = randomUUID(), userId = randomUUID();
    userIds.push(userId);
    await run(sql`INSERT INTO users (id, email, name, kind, is_agent, email_verified) VALUES (${userId}, ${`${userId}@test.invalid`}, ${name}, 'agent', true, true)`);
    await run(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${orgId}, ${userId}, 'member', true)`);
    await run(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by, trust_level, heartbeat_overrides)
      VALUES (${id}, ${orgId}, ${userId}, ${name}, ${`${name.toLowerCase()}-${id}`}, 'custom', 'test', true, true, ${createdBy}, 'autonomous',
        ${access === undefined ? null : JSON.stringify({ access_policy: access })}::jsonb)`);
    await run(sql`UPDATE users SET agent_employee_id = ${id} WHERE id = ${userId}`);
    return { id, userId, name };
  }

  async function join(spaceId: string, userId: string) {
    await run(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${spaceId}, ${userId})`);
  }

  async function room(type: 'public' | 'private' | 'dm' | 'group_dm' | 'agent_conversation', members: string[]) {
    const id = randomUUID();
    await run(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${id}, ${orgId}, ${`room-${id.slice(0, 8)}`}, ${type}, ${members[0] ?? null})`);
    for (const member of members) await join(id, member);
    return id;
  }

  async function team(members: string[]) {
    const id = randomUUID();
    await run(sql`INSERT INTO teams (id, org_id, name, handle) VALUES (${id}, ${orgId}, 'Design', ${`t-${id.slice(0, 8)}`})`);
    for (const member of members) await run(sql`INSERT INTO team_members (id, org_id, team_id, user_id) VALUES (${randomUUID()}, ${orgId}, ${id}, ${member})`);
    return id;
  }

  async function say(spaceId: string, userId: string, content = 'please take this', parentId: string | null = null) {
    const id = randomUUID();
    await run(sql`INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id) VALUES (${id}, ${orgId}, ${spaceId}, ${userId}, ${content}, ${parentId})`);
    return id;
  }

  const projectId = randomUUID();
  let projectMade = false;
  async function task(createdBy: string, options: { assigneeId?: string; visibleTo?: string[] } = {}) {
    if (!projectMade) await run(sql`INSERT INTO projects (id, org_id, name, prefix) VALUES (${projectId}, ${orgId}, 'Shop', 'SHOP')`);
    projectMade = true;
    const id = randomUUID();
    await run(sql`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id, metadata)
      VALUES (${id}, ${orgId}, ${projectId}, (SELECT coalesce(max(number), 0) + 1 FROM tasks WHERE project_id = ${projectId}), 'Pick a name', ${createdBy}, ${options.assigneeId ?? null},
        ${JSON.stringify(options.visibleTo ? { visibility: 'restricted', visible_user_ids: options.visibleTo } : {})}::jsonb)`);
    return id;
  }

  /** A document in a private drive, open to `readers`, with one comment by `author`. */
  async function commentedDocument(author: string, readers: string[]) {
    const driveId = randomUUID(), documentId = randomUUID(), commentId = randomUUID();
    await run(sql`INSERT INTO drives (id, org_id, name, kind, created_by) VALUES (${driveId}, ${orgId}, 'Drive', 'private', ${author})`);
    for (const reader of readers) {
      await run(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role)
        VALUES (${randomUUID()}, ${orgId}, ${driveId}, 'user', ${reader}, 'full')`);
    }
    await run(sql`INSERT INTO documents (id, org_id, drive_id, title, content_json, created_by)
      VALUES (${documentId}, ${orgId}, ${driveId}, 'Name ideas', '{"type":"doc","content":[{"type":"paragraph"}]}', ${author})`);
    await run(sql`INSERT INTO document_comments (id, org_id, document_id, body_json, body_text, author_user_id)
      VALUES (${commentId}, ${orgId}, ${documentId}, '{"type":"doc","content":[]}', 'shorter please', ${author})`);
    return { driveId, documentId, commentId };
  }

  /** The rows a test left behind, children first. A table without org_id is cleaned by its parent. */
  async function drop() {
    await run(sql`UPDATE users SET agent_employee_id = NULL WHERE id IN (SELECT user_id FROM agent_employees WHERE org_id = ${orgId})`);
    for (const table of [
      'attention_events', 'attention_deliveries', 'attention_items', 'notifications', 'agent_channel_delivery_attempts', 'agent_channel_cursors', 'agent_channel_connections',
      'agent_channel_tokens', 'agent_mcp_call_audit', 'action_receipts', 'agent_cooperative_log', 'agent_action_approvers', 'document_suggestions', 'agent_actions', 'agent_channel_events',
      'workflow_web_sends', 'workflow_rule_settings', 'workflow_rules', 'task_sign_offs', 'event_reminders', 'events', 'member_exports', 'document_outside_links',
      'message_attachments', 'files', 'document_comment_replies', 'document_comments', 'document_versions', 'documents', 'doc_folders', 'drive_members', 'drives', 'task_activity', 'task_comments', 'task_time_entries', 'task_imports', 'project_updates', 'tasks', 'projects', 'messages',
      'team_members', 'teams', 'mcp_tokens', 'api_keys', 'audit_log', 'job_queue', 'agent_schedules',
    ]) {
      const present = await run(sql`SELECT 1 FROM information_schema.columns WHERE table_name = ${table} AND column_name = 'org_id'`);
      if (present.rows.length > 0) await run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${orgId}`);
    }
    await run(sql`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = ${orgId})`);
    for (const table of ['spaces', 'agent_employees', 'org_members']) await run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${orgId}`);
    for (const id of userIds) await run(sql`DELETE FROM users WHERE id = ${id}`);
    await run(sql`DELETE FROM orgs WHERE id = ${orgId}`);
  }

  return { orgId, projectId, person, agent, join, room, team, say, task, commentedDocument, drop, run };
}
