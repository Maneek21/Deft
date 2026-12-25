/**
 * Every member's own Claude and own Codex in Deft.
 *
 * An active owner, admin or member can connect one of each. It is theirs
 * alone: nobody can open it to others, its settings are fixed, and it reads
 * and writes at most what its owner may (lib/mcp-tools/personal-access.ts).
 * An owner or admin can pause, resume and delete it, and can switch personal
 * agents off for the workspace (lib/personal-agent-rule.ts).
 */
import { and, asc, eq, getTableColumns, ne, sql } from 'drizzle-orm';
import { agentEmployees, agentEmployeeSkills, auditLog, orgMembers, orgs, skills, spaceMembers, spaces, users } from '@deft/db/schema';
import { mergeAccessPolicyIntoHeartbeatOverrides } from './agent-access-policy.js';
import { logAuditEvent } from './audit.js';
import { issueAgentChannelToken } from './agent-channel.js';
import { currentDailyUsage } from './agent-daily-limit.js';
import { documentAccessScopes } from './agent-document-access.js';
import { manageAgent, refuseAgentManagement, type AgentManagementResult, type AgentManagementTx } from './agent-management.js';
import { baseSlugForName, workspaceAgentNames } from './agent-names.js';
import { employeeOwnerSql } from './agent-owner-rule.js';
import { resetPersonalProgram, takeOverFromEarlierProgram } from './agent-personal-program.js';
import { cancelPersonalAgentWork, lockPersonalAgentWork, personalAgentWorkWaits, STOPPED_AGENT_WORK_SWEEP_JOB, waitForLocksUntil } from './agent-stopped-work.js';
import { prepareAgentChannelToken, prepareEmployeeApiKey } from './agent-token-material.js';
import { db } from './db.js';
import { issueScopedEmployeeMcpToken } from './mcp-token.js';
import {
  PERSONAL_AGENT_MARK, PERSONAL_AGENTS_OFF_MESSAGE, PERSONAL_AGENTS_SETTING, PERSONAL_PROGRAM_LABEL, PERSONAL_PROGRAM_RUNTIME,
  personalAgentProgram, personalAgentRowSql, personalAgentsOfSql, personalAgentsOn, personalAgentsOnFor, type PersonalProgram,
} from './personal-agent-rule.js';
import { enqueue, QUEUE_NAMES } from './queues.js';

const MAX_DAILY_ACTIONS = 50;

type Keys = { mcp: string; channel: string };
type Prepared = { mcp: Awaited<ReturnType<typeof prepareEmployeeApiKey>>; channel: Awaited<ReturnType<typeof prepareAgentChannelToken>> };

const prepareKeys = async (): Promise<Prepared> => ({ mcp: await prepareEmployeeApiKey(), channel: await prepareAgentChannelToken() });

function firstName(name: string): string {
  // One line, and short enough to leave room for the program and the brackets.
  return [...(name.trim().split(/\s+/, 1)[0] ?? '').replace(/[\p{Cc}\u2028-\u202e\u2066-\u2069]/gu, '')].slice(0, 60).join('');
}

/** "Claude (Mei)": what everyone sees. Its owner also reaches it as @claude. */
export function personalAgentName(program: PersonalProgram, ownerName: string): string {
  return `${PERSONAL_PROGRAM_LABEL[program]} (${firstName(ownerName) || 'member'})`;
}

async function issueKeys(tx: AgentManagementTx, agent: { orgId: string; id: string; name: string; ownerId: string }, prepared: Prepared): Promise<Keys> {
  // Standard tools with document read and edit. No App scope, and no module read.
  const mcp = await issueScopedEmployeeMcpToken({
    executor: tx, orgId: agent.orgId, employeeId: agent.id, name: `${agent.name} MCP token`, createdBy: agent.ownerId,
    prepared: prepared.mcp, resourceScopes: documentAccessScopes({ read: true, write: true }), withoutModules: true, revokeExisting: true,
  });
  const channel = await issueAgentChannelToken({
    executor: tx, prepared: prepared.channel, orgId: agent.orgId, employeeId: agent.id, employeeName: agent.name,
    createdBy: agent.ownerId, deactivateExisting: true,
  });
  return { mcp: mcp.raw, channel: channel.raw };
}

export type ConnectResult =
  | { ok: true; id: string; keys: Keys }
  | { ok: false; status: 403 | 409; code: 'FORBIDDEN' | 'PERSONAL_AGENTS_OFF' | 'ALREADY_CONNECTED'; error: string };

/** Makes the caller's own agent with its keys and its direct message, all or nothing. */
export async function connectPersonalAgent(orgId: string, ownerId: string, program: PersonalProgram): Promise<ConnectResult> {
  const label = PERSONAL_PROGRAM_LABEL[program];
  const refusal = async (reader: Pick<typeof db, 'select'>, lock: boolean): Promise<Extract<ConnectResult, { ok: false }> | null> => {
    const membership = reader.select({ role: orgMembers.role }).from(orgMembers)
      .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, ownerId), eq(orgMembers.is_active, true), ne(orgMembers.role, 'guest')));
    const [member] = await (lock ? membership.for('update') : membership);
    if (!member) return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Guests can’t connect their own Claude or Codex.' };
    if (!(await personalAgentsOnFor(orgId, reader))) return { ok: false, status: 403, code: 'PERSONAL_AGENTS_OFF', error: PERSONAL_AGENTS_OFF_MESSAGE };
    const [existing] = await reader.select({ id: agentEmployees.id }).from(agentEmployees)
      .where(and(personalAgentsOfSql(orgId, ownerId), sql`${agentEmployees.heartbeat_overrides} ->> ${PERSONAL_AGENT_MARK} = ${program}`)).limit(1);
    return existing ? { ok: false, status: 409, code: 'ALREADY_CONNECTED', error: `You have already connected your ${label}.` } : null;
  };
  // Answered before the keys are hashed, and again under the locks.
  const early = await refusal(db, false);
  if (early) return early;
  const prepared = await prepareKeys();

  return db.transaction(async (tx): Promise<ConnectResult> => {
    // The account, then the membership: the order a removal takes. The second
    // of two requests waits for this row and then finds the first one's agent.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, ownerId)).for('key share');
    const [locked] = await tx.select({ id: orgMembers.id }).from(orgMembers)
      .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, ownerId))).for('update');
    // Holds the workspace row, so the switch is not turned off meanwhile.
    const names = await workspaceAgentNames(tx, orgId);
    const refused = await refusal(tx, true);
    if (!locked || refused) return refused!;

    const [owner] = await tx.select({ name: users.name }).from(users).where(eq(users.id, ownerId));
    const name = personalAgentName(program, owner!.name);
    // Never the plain handle: that one belongs to everybody's own agent.
    const base = `${program}-${baseSlugForName(firstName(owner!.name)) || 'member'}`;
    let slug = base;
    for (let n = 2; names.slugTaken(slug); n += 1) slug = `${base}-${n}`;

    const [account] = await tx.insert(users).values({ name, is_agent: true, kind: 'agent', title: 'Personal agent', email_verified: true }).returning({ id: users.id });
    await tx.insert(orgMembers).values({ org_id: orgId, user_id: account!.id, role: 'member' });
    const [employee] = await tx.insert(agentEmployees).values({
      org_id: orgId, user_id: account!.id, name, slug, role: 'custom', runtime_kind: PERSONAL_PROGRAM_RUNTIME[program],
      job_title: 'Personal agent', wake_mode: 'external_chat', system_prompt: `${name} connects to Deft via MCP.`,
      mcp_connection_ids: null, disabled_tools: null, space_ids: null, project_ids: null,
      trust_level: 'conservative', max_daily_actions: MAX_DAILY_ACTIONS, is_byoa: true, heartbeat_enabled: false,
      heartbeat_overrides: {
        ...mergeAccessPolicyIntoHeartbeatOverrides(null, { preset: 'private' }),
        [PERSONAL_AGENT_MARK]: program, handle_aliases: [program],
      },
      created_by: ownerId,
    }).returning({ id: agentEmployees.id });
    await tx.update(users).set({ agent_employee_id: employee!.id }).where(eq(users.id, account!.id));

    const [workspaceSkill] = await tx.select({ id: skills.id, version: skills.version }).from(skills)
      .where(and(eq(skills.source, 'bundled'), sql`${skills.org_id} is null`, eq(skills.slug, 'deft-workspace'), eq(skills.is_deleted, false))).limit(1);
    if (workspaceSkill) {
      await tx.insert(agentEmployeeSkills).values({ agent_employee_id: employee!.id, skill_id: workspaceSkill.id, installed_version: workspaceSkill.version }).onConflictDoNothing();
    }

    const [dm] = await tx.insert(spaces).values({ org_id: orgId, name: `${owner!.name}, ${name}`, type: 'dm', created_by: ownerId }).returning({ id: spaces.id });
    await tx.insert(spaceMembers).values([{ space_id: dm!.id, user_id: ownerId }, { space_id: dm!.id, user_id: account!.id }]);

    const keys = await issueKeys(tx, { orgId, id: employee!.id, name, ownerId }, prepared);
    await logAuditEvent({
      orgId, actorType: 'user', actorId: ownerId, action: 'agent_employee.personal_connect', entityType: 'agent_employee', entityId: employee!.id,
      afterState: { program },
    }, tx);
    return { ok: true, id: employee!.id, keys };
  });
}

/** New keys for the owner's own agent. The old ones end at once. */
export async function renewPersonalAgentKeys(orgId: string, ownerId: string, id: string): Promise<AgentManagementResult<Keys>> {
  const prepared = await prepareKeys();
  return manageAgent({ userId: ownerId, orgId, memberAccess: 'creator', requiresOwner: true, changes: { setupCode: true } }, id, async (tx) => {
    const [agent] = await tx.select({ name: agentEmployees.name }).from(agentEmployees)
      .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, id), eq(agentEmployees.is_deleted, false), personalAgentRowSql)).for('no key update');
    if (!agent) return refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
    if (!(await personalAgentsOnFor(orgId, tx))) return refuseAgentManagement({ status: 403, error: PERSONAL_AGENTS_OFF_MESSAGE, code: 'FORBIDDEN' });
    const keys = await issueKeys(tx, { orgId, id, name: agent.name, ownerId }, prepared);
    const key = { org_id: orgId, employee_id: id };
    await takeOverFromEarlierProgram(tx, key, null);
    await resetPersonalProgram(tx, key);
    return keys;
  });
}

/**
 * What came of pressing the switch. `unfinished`: they are still off, because old work could not all be cancelled.
 * `switched_off`: they are off, because somebody turned them off after this request to turn them on began.
 */
export type SwitchResult = 'done' | 'not_allowed' | 'unfinished' | 'switched_off';
/** Turning on gives up after this long, and a pause between tries. */
const FINISH_WITHIN_MS = 20_000;
const FINISH_AGAIN_MS = 200;
const SWITCH_AUDIT_ACTION = 'org.personal_agents';

/**
 * Turns personal agents on or off for the workspace. Off commits by itself:
 * every way in reads it live, so from then on nothing of theirs gets in. It
 * then cancels all their waiting work in batches; the sweep queued with the
 * switch does it if this is interrupted. On first cancels what is left of
 * that, while they are still off, and only then switches, unless somebody
 * turned them off since it began: the last press wins. Keys and pauses stay
 * as they are, so on again needs no new setup and resumes nothing an admin paused.
 */
export async function setPersonalAgentsOn(orgId: string, actorId: string, on: boolean): Promise<SwitchResult> {
  if (on) return turnPersonalAgentsOn(orgId, actorId);
  if (!(await switchPersonalAgentsOff(orgId, actorId))) return 'not_allowed';
  // The switch is made. What this leaves over, the sweep cancels.
  try { await cancelPersonalAgentWork(orgId); } catch { console.error('[personal-agents] could not cancel all waiting work; the sweep goes on'); }
  return 'done';
}

async function turnPersonalAgentsOn(orgId: string, actorId: string): Promise<SwitchResult> {
  const until = Date.now() + FINISH_WITHIN_MS;
  const offBefore = await timesTurnedOff(db, orgId);
  for (;;) {
    // Alone with the work of these agents: whatever still waits is seen here, and no batch goes on after this commits.
    const result = await db.transaction(async (tx) => {
      await waitForLocksUntil(tx, until);
      await lockPersonalAgentWork(tx, orgId, 'switch');
      await waitForLocksUntil(tx, until);
      if (!(await mayChangeSwitch(tx, orgId, actorId))) return 'not_allowed' as const;
      await waitForLocksUntil(tx, until);
      const [org] = await tx.select({ config: orgs.ai_config }).from(orgs).where(eq(orgs.id, orgId)).for('no key update');
      if (org && personalAgentsOn(org.config)) return 'done' as const;
      if (await timesTurnedOff(tx, orgId) !== offBefore) return 'switched_off' as const;
      if (await personalAgentWorkWaits(tx, orgId)) return 'unfinished' as const;
      await writeSwitch(tx, orgId, actorId, true);
      return 'done' as const;
    }).catch((error: unknown) => {
      if (isLockTimeout(error)) return 'unfinished' as const;
      throw error;
    });
    if (result !== 'unfinished' || Date.now() >= until) return result;
    try {
      await cancelPersonalAgentWork(orgId, until);
    } catch {
      console.error('[personal-agents] could not cancel all waiting work; personal agents stay off');
      return 'unfinished';
    }
    if (await personalAgentWorkWaits(db, orgId)) await new Promise((again) => { setTimeout(again, Math.min(FINISH_AGAIN_MS, Math.max(0, until - Date.now()))); });
  }
}

/** Each press writes its audit entry with the switch, under the workspace row's lock. Counted, because an entry has the time its transaction began. */
async function timesTurnedOff(reader: Pick<typeof db, '$count'>, orgId: string): Promise<number> {
  return reader.$count(auditLog, and(
    eq(auditLog.entity_type, 'org'), eq(auditLog.entity_id, orgId), eq(auditLog.org_id, orgId), eq(auditLog.action, SWITCH_AUDIT_ACTION),
    sql`${auditLog.after_state} -> 'personal_agents' = 'false'::jsonb`,
  ));
}

function isLockTimeout(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if ((current as { code?: unknown }).code === '55P03') return true;
  }
  return false;
}

async function mayChangeSwitch(tx: AgentManagementTx, orgId: string, actorId: string): Promise<boolean> {
  const [manager] = await tx.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, actorId), eq(orgMembers.is_active, true))).for('share');
  return manager?.role === 'owner' || manager?.role === 'admin';
}

async function writeSwitch(tx: AgentManagementTx, orgId: string, actorId: string, on: boolean): Promise<void> {
  await tx.update(orgs).set({
    ai_config: sql`(case when jsonb_typeof(${orgs.ai_config}) = 'object' then ${orgs.ai_config} else '{}'::jsonb end)
      || ${JSON.stringify({ [PERSONAL_AGENTS_SETTING]: on })}::jsonb`,
  }).where(eq(orgs.id, orgId));
  await logAuditEvent({ orgId, actorType: 'user', actorId, action: SWITCH_AUDIT_ACTION, entityType: 'org', entityId: orgId, afterState: { personal_agents: on } }, tx);
}

/** Off, and nothing else, in one short transaction. False for anyone but an owner or admin. */
export async function switchPersonalAgentsOff(orgId: string, actorId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!(await mayChangeSwitch(tx, orgId, actorId))) return false;
    await writeSwitch(tx, orgId, actorId, false);
    await enqueue(QUEUE_NAMES.SCHEDULED_JOBS, STOPPED_AGENT_WORK_SWEEP_JOB, { orgId }, { orgId, delay: 60_000, executor: tx });
    return true;
  });
}

/** After its owner changed their name. Never fails the name change. */
export async function renamePersonalAgents(ownerId: string): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const [owner] = await tx.select({ name: users.name }).from(users).where(eq(users.id, ownerId)).for('key share');
      if (!owner) return;
      const agents = await tx.select({ id: agentEmployees.id, userId: agentEmployees.user_id, orgId: agentEmployees.org_id, overrides: agentEmployees.heartbeat_overrides })
        .from(agentEmployees).where(and(eq(agentEmployees.created_by, ownerId), eq(agentEmployees.is_deleted, false), personalAgentRowSql))
        .orderBy(asc(agentEmployees.user_id));
      for (const agent of agents) {
        const program = personalAgentProgram(agent.overrides);
        if (!program) continue;
        const name = personalAgentName(program, owner.name);
        // eslint-disable-next-line no-await-in-loop
        await tx.update(users).set({ name }).where(and(eq(users.id, agent.userId), eq(users.kind, 'agent')));
        // eslint-disable-next-line no-await-in-loop
        await tx.update(agentEmployees).set({ name }).where(and(eq(agentEmployees.org_id, agent.orgId), eq(agentEmployees.id, agent.id)));
      }
    });
  } catch {
    console.error('[personal-agents] could not rename the agents of a person who changed their name');
  }
}

/** The caller's own agents, for their page. */
export function ownPersonalAgents(orgId: string, ownerId: string) {
  return db.select({ ...getTableColumns(agentEmployees), ...currentDailyUsage }).from(agentEmployees)
    .where(and(personalAgentsOfSql(orgId, ownerId), sql`${employeeOwnerSql(orgId)} = ${ownerId}`)).orderBy(asc(agentEmployees.created_at));
}
