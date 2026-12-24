/**
 * The mark of a personal agent, and the workspace switch for all of them.
 *
 * Every member can connect one personal Claude and one personal Codex
 * (lib/personal-agents.ts). The server writes the mark in
 * `heartbeat_overrides` when it makes one, and its owner is `created_by`. An
 * agent an owner or admin creates in the usual way has no mark, also when it
 * runs on Claude Code or Codex.
 */
import { and, eq, isNull, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { agentEmployees, orgs } from '@deft/db/schema';
import type { db } from './db.js';

/** What a workspace that never chose gets. The only place this is decided. */
export const PERSONAL_AGENTS_ON_BY_DEFAULT = true;

/** `orgs.ai_config.personal_agents`: true or false. */
export const PERSONAL_AGENTS_SETTING = 'personal_agents';
/** `agent_employees.heartbeat_overrides.personal_agent`: the program. */
export const PERSONAL_AGENT_MARK = 'personal_agent';

export const PERSONAL_PROGRAMS = ['claude', 'codex'] as const;
export type PersonalProgram = (typeof PERSONAL_PROGRAMS)[number];
export const PERSONAL_PROGRAM_LABEL: Record<PersonalProgram, string> = { claude: 'Claude', codex: 'Codex' };
export const PERSONAL_PROGRAM_RUNTIME = { claude: 'claude_code', codex: 'codex' } as const;

export const FIXED_AGENT_REFUSAL = 'The settings of a personal agent are fixed.';
export const PERSONAL_AGENTS_OFF_MESSAGE = 'Personal agents are off in this workspace.';

const settingName = sql.raw(`'${PERSONAL_AGENTS_SETTING}'`);
const markName = sql.raw(`'${PERSONAL_AGENT_MARK}'`);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Missing means the default. Anything that is not true or false is off. */
export function personalAgentsOn(aiConfig: unknown): boolean {
  if (!isObject(aiConfig)) return false;
  return Object.hasOwn(aiConfig, PERSONAL_AGENTS_SETTING) ? aiConfig[PERSONAL_AGENTS_SETTING] === true : PERSONAL_AGENTS_ON_BY_DEFAULT;
}

/** The same rule, read at that moment. */
export function personalAgentsOnSql(orgId: SQLWrapper | string): SQL<boolean> {
  const config = sql.raw('switch_org.ai_config');
  return sql<boolean>`coalesce((select case when jsonb_typeof(${config}) is distinct from 'object' then false
      when not ${config} ? ${settingName} then ${sql.raw(String(PERSONAL_AGENTS_ON_BY_DEFAULT))}
      else ${config} -> ${settingName} = 'true'::jsonb end
    from orgs switch_org where switch_org.id = ${orgId}), false)`;
}

export async function personalAgentsOnFor(orgId: string, reader: Pick<typeof db, 'select'>): Promise<boolean> {
  const [row] = await reader.select({ config: orgs.ai_config }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  return Boolean(row) && personalAgentsOn(row!.config);
}

/** `next` with the switch as `current` has it. What cannot be read is off, and stays off. */
export function withCurrentSwitch(next: Record<string, unknown>, current: unknown): Record<string, unknown> {
  const { [PERSONAL_AGENTS_SETTING]: _read, ...rest } = next;
  if (!isObject(current)) return { ...rest, [PERSONAL_AGENTS_SETTING]: false };
  return Object.hasOwn(current, PERSONAL_AGENTS_SETTING) ? { ...rest, [PERSONAL_AGENTS_SETTING]: current[PERSONAL_AGENTS_SETTING] } : rest;
}

/**
 * Stores `next` as `orgs.ai_config`. The other settings are read, changed and
 * written back whole, so the switch is taken from the row itself, under its
 * lock: a value read earlier could undo a switch made in between.
 */
export async function writeAiConfig(orgId: string, next: object, database: Pick<typeof db, 'transaction'>): Promise<void> {
  await database.transaction(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM orgs WHERE id = ${orgId} FOR NO KEY UPDATE`);
    const [row] = await tx.select({ ai_config: orgs.ai_config }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
    await tx.update(orgs).set({ ai_config: withCurrentSwitch({ ...next }, row?.ai_config) }).where(eq(orgs.id, orgId));
  });
}

/** Whether these `heartbeat_overrides` carry the mark, whatever its value. */
export function isPersonalAgent(overrides: unknown): boolean {
  return isObject(overrides) && Object.hasOwn(overrides, PERSONAL_AGENT_MARK);
}

export function personalAgentProgram(overrides: unknown): PersonalProgram | null {
  const mark = isObject(overrides) ? overrides[PERSONAL_AGENT_MARK] : null;
  return PERSONAL_PROGRAMS.find((program) => program === mark) ?? null;
}

/** Set when an owner or admin pauses somebody's personal agent. Its owner can then neither resume nor replace it. */
export const PAUSED_BY_ADMIN = 'paused_by_admin';
export const PAUSED_BY_ADMIN_MESSAGE = 'An owner or admin paused this agent. Ask them to resume it.';
export function isPausedByAdmin(overrides: unknown): boolean {
  return isObject(overrides) && overrides[PAUSED_BY_ADMIN] === true;
}

export function isPersonalAgentSql(overrides: SQLWrapper): SQL<boolean> {
  return sql<boolean>`coalesce(${overrides} ? ${markName}, false)`;
}

/** On agent_employees. */
export const personalAgentRowSql = isPersonalAgentSql(agentEmployees.heartbeat_overrides);

/** The agent `id`, when it is a personal one: whose it is and which program. */
export async function findPersonalAgent(orgId: string, id: string, reader: Pick<typeof db, 'execute'>) {
  const [row] = (await reader.execute(sql`SELECT found.created_by AS owner_id, found.heartbeat_overrides AS overrides FROM agent_employees found
    WHERE found.org_id = ${orgId} AND found.id = ${id} AND ${isPersonalAgentSql(sql`found.heartbeat_overrides`)}`)).rows as Array<{ owner_id: string | null; overrides: unknown }>;
  if (!row || !isPersonalAgent(row.overrides)) return null;
  // Someone who left and came back has no claim on the agent they had before.
  const left = isObject(row.overrides) && String(row.overrides.owner_left) === 'true';
  return { ownerId: left ? null : row.owner_id, overrides: row.overrides };
}

/** The personal agents of `ownerId` that are still theirs. One from before they left the workspace no longer is. */
export function personalAgentsOfSql(orgId: string, ownerId: string) {
  return and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.created_by, ownerId), eq(agentEmployees.is_deleted, false),
    personalAgentRowSql, isNull(sql`${agentEmployees.heartbeat_overrides} -> 'owner_left'`))!;
}
