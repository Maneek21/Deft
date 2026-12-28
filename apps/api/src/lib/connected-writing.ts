// Connected writing: an app that somebody connected to their own account may
// ask Defty to write from a text that the app sends along. Off until an owner
// or admin turns it on (routes/connected-writing.ts), and not on hosted Deft.
//
// - Who: a current member, never a guest, through an app with the permission
//   ask:defty. An app gets that only over OAuth (lib/oauth-mcp.ts).
// - Where the text goes: to the provider the workspace itself chose for Defty,
//   with a key or an Ollama address of its own, never one of the server
//   (workspaceWritingProvider). The app shows its name before it asks.
// - Each question is taken in one step (takeQuestion): off, the person, the
//   limits and the provider are all as they are at that moment.
// - A question that failed counts too: the provider may have charged for it.
// - No words of a question or an answer are stored or logged.
import { createHmac } from 'node:crypto';
import { and, eq, gte, isNull, lt, sql } from 'drizzle-orm';
import { connectedWritingQuestions, workspaceConnectedWriting } from '@deft/db/connected-writing';
import { orgMembers, orgs, users } from '@deft/db/schema';
import { isCustomAiProviderAddress } from './ai-provider-address.js';
import { privateDeftyEndpoint } from './app-private-defty-model.js';
import { askForWriting, type WritingAnswer } from './connected-writing-question.js';
import { db } from './db.js';
import { derivedKey } from './encryption.js';
import { isHostedMode } from './hosted-mode.js';
import { logNumber } from './log-metadata.js';
import { decodeOrgAIConfig, resolveReasonProviderFromConfig, type OrgAIConfigStored, type ResolvedReasonProvider } from './org-ai-config.js';
import { activeOrgMembershipWhere } from './org-membership.js';
import { getDayBoundaries } from './task-dates.js';

export const WRITING_PER_PERSON_A_DAY = 40;
export const WRITING_PER_WORKSPACE_A_DAY = 200;
const RUNNING_PER_WORKSPACE = 4;
const ASK_FOR_MS = 50_000;
/** A question ends by itself after this, also when the server stopped in between. */
const RUNS_FOR_MS = 60_000;
const DAY_MS = 86_400_000;
const KEEP_FOR_MS = 60 * DAY_MS;

export const WRITING_OFF = 'Writing for connected apps is off in this workspace. An owner or admin can turn it on in Settings > AI configuration.';
export const WRITING_NOT_HERE = 'This is not available to you here.';

export type WritingProvider = { ok: true; resolved: ResolvedReasonProvider; name: string; to: string }
  /** `headers`: the server adds headers of its own to every request to Anthropic, so a key does not help. */
  | { ok: false; headers: boolean };

const NAMES = { anthropic: 'Anthropic', openai: 'OpenAI', openrouter: 'OpenRouter' } as const;

/**
 * The provider a question goes to: the one the workspace chose for Defty, with
 * its own key or Ollama address, or none. `to` marks the exact place without
 * giving it away: another address gives another mark, a new key does not.
 * Never throws: platform_context asks it too.
 */
export function workspaceWritingProvider(orgId: string, stored: unknown): WritingProvider {
  try {
    const chosen = resolveReasonProviderFromConfig(decodeOrgAIConfig((stored ?? {}) as OrgAIConfigStored), { ownOnly: true });
    // Before privateDeftyEndpoint, which would fill in an address of this machine.
    if (chosen.provider === 'ollama' ? !chosen.baseUrl : !chosen.apiKey) return { ok: false, headers: false };
    if (chosen.provider === 'anthropic' && process.env.ANTHROPIC_CUSTOM_HEADERS?.trim()) return { ok: false, headers: true };
    const address = privateDeftyEndpoint(chosen);
    const name = chosen.provider === 'ollama' ? 'the Ollama server your workspace chose'
      : isCustomAiProviderAddress(chosen.provider, address) ? 'another address your workspace chose' : NAMES[chosen.provider];
    const to = createHmac('sha256', derivedKey('deft.connected_writing.place.v1'))
      .update(JSON.stringify(['connected_writing', orgId, chosen.provider, address])).digest('base64url');
    return { ok: true, resolved: { ...chosen, baseUrl: address }, name, to };
  } catch {
    return { ok: false, headers: false };
  }
}

type Caller = { org_id: string; user_id: string; principal_kind?: 'human' | 'oauth'; client_id?: string; signal?: AbortSignal };

/** What an app is told (platform_context, `defty_writing`): where a text would go, or null when this person cannot ask through it. Never throws. */
export async function writingOffer(caller: Caller): Promise<{ provider: string; to: string } | null> {
  if (caller.principal_kind !== 'oauth' || isHostedMode()) return null;
  try {
    const [row] = await db.select({ ai_config: orgs.ai_config }).from(workspaceConnectedWriting)
      .innerJoin(orgs, eq(orgs.id, workspaceConnectedWriting.org_id))
      .innerJoin(orgMembers, activeOrgMembershipWhere(orgs.id, caller.user_id))
      .where(and(eq(workspaceConnectedWriting.org_id, caller.org_id), eq(workspaceConnectedWriting.enabled, true), sql`${orgMembers.role} <> 'guest'`))
      .limit(1);
    const provider = row && workspaceWritingProvider(caller.org_id, row.ai_config);
    return provider?.ok ? { provider: provider.name, to: provider.to } : null;
  } catch {
    console.warn('[connected-writing] The setting could not be read');
    return null;
  }
}

/** Whether the switch is on, for the pages where a person gives the permission. */
export async function writingIsOn(orgId: string): Promise<boolean> {
  if (isHostedMode()) return false;
  const [row] = await db.select({ enabled: workspaceConnectedWriting.enabled }).from(workspaceConnectedWriting)
    .where(eq(workspaceConnectedWriting.org_id, orgId)).limit(1);
  return row?.enabled ?? false;
}

export type ConnectedWritingSettings = {
  enabled: boolean; questions_30_days: number; tokens_30_days: number; per_person_a_day: number; per_workspace_a_day: number;
};

export async function readConnectedWritingSettings(orgId: string): Promise<ConnectedWritingSettings> {
  const [[row], [used]] = await Promise.all([
    db.select({ enabled: workspaceConnectedWriting.enabled }).from(workspaceConnectedWriting).where(eq(workspaceConnectedWriting.org_id, orgId)).limit(1),
    db.select({
      questions: sql<number>`count(*)::int`,
      tokens: sql<number>`coalesce(sum(coalesce(${connectedWritingQuestions.tokens_in}, 0)::bigint + coalesce(${connectedWritingQuestions.tokens_out}, 0)), 0)::float8`,
    }).from(connectedWritingQuestions)
      .where(and(eq(connectedWritingQuestions.org_id, orgId), gte(connectedWritingQuestions.asked_at, new Date(Date.now() - 30 * DAY_MS)))),
  ]);
  return {
    enabled: row?.enabled ?? false, questions_30_days: used!.questions, tokens_30_days: used!.tokens,
    per_person_a_day: WRITING_PER_PERSON_A_DAY, per_workspace_a_day: WRITING_PER_WORKSPACE_A_DAY,
  };
}

export type WritingRefusal = { error: string } & (
  | { code: 'OFF' | 'NOT_FOR_YOU' | 'NO_PROVIDER' | 'PROVIDER_CHANGED' | 'ASKED_ALREADY' | 'NO_ANSWER' | 'NOT_WRITTEN' }
  | { code: 'BUSY'; whose: 'person' | 'workspace' }
  | { code: 'DAY_USED_UP'; whose: 'person' | 'workspace'; new_day_at: string }
  | { code: 'PROVIDER_REFUSED'; status?: number; why?: 'too_long' | 'elsewhere' }
);

export type WritingQuestion = { request: string; to: string; wish: string; text: string };

/**
 * Takes one question, or says why not. The row of the workspace's switch is
 * locked, so the questions of a workspace pass here one after the other. The
 * commit is the moment that counts: who is removed after it still gets this
 * one answer. `until` is on the clock of performance.now().
 */
async function takeQuestion(caller: Caller, question: WritingQuestion): Promise<{ taken: ResolvedReasonProvider; until: number } | WritingRefusal> {
  const { org_id: orgId, user_id: userId } = caller;
  const asked = connectedWritingQuestions;
  return db.transaction(async (tx) => {
    // Account, then membership, as everything that changes a membership does (lib/membership-guard.ts).
    const [person] = await tx.select({ kind: users.kind }).from(users).where(eq(users.id, userId)).for('share');
    const [member] = await tx.select({ role: orgMembers.role }).from(orgMembers).where(activeOrgMembershipWhere(orgId, userId)).for('share');
    const [workspace] = await tx.select({ ai_config: orgs.ai_config, timezone: orgs.timezone }).from(orgs).where(eq(orgs.id, orgId)).for('share');
    if (person?.kind !== 'human' || !member || member.role === 'guest' || !workspace) return { code: 'NOT_FOR_YOU', error: WRITING_NOT_HERE };
    const [setting] = await tx.select({ enabled: workspaceConnectedWriting.enabled }).from(workspaceConnectedWriting)
      .where(eq(workspaceConnectedWriting.org_id, orgId)).for('update');
    if (!setting?.enabled) return { code: 'OFF', error: WRITING_OFF };

    // The time once, with every lock in hand. Taken here first, so waiting for it only shortens the question.
    const until = performance.now() + ASK_FOR_MS;
    const clock = await tx.execute(sql`SELECT extract(epoch FROM clock_timestamp())::float8 * 1000 AS now`);
    const now = Number((clock.rows[0] as { now: unknown }).now);

    const [same] = await tx.select({ id: asked.id }).from(asked).where(and(eq(asked.org_id, orgId), eq(asked.id, question.request)));
    if (same) return { code: 'ASKED_ALREADY', error: 'This question was asked already, and is not asked again.' };

    const today = getDayBoundaries(workspace.timezone ?? 'UTC', 0, new Date(now));
    const mine = sql`${asked.user_id} = ${userId}`;
    const runs = sql`${asked.ended_at} IS NULL AND ${asked.run_until} > ${new Date(now)}`;
    const isToday = sql`${asked.asked_at} >= ${today.start}`;
    const [counts] = await tx.select({
      running: sql<number>`(count(*) FILTER (WHERE ${runs}))::int`, myRunning: sql<number>`(count(*) FILTER (WHERE ${runs} AND ${mine}))::int`,
      today: sql<number>`(count(*) FILTER (WHERE ${isToday}))::int`, myToday: sql<number>`(count(*) FILTER (WHERE ${isToday} AND ${mine}))::int`,
    }).from(asked).where(and(eq(asked.org_id, orgId), gte(asked.asked_at, new Date(Math.min(today.start.getTime(), now - RUNS_FOR_MS)))));
    if (counts!.myRunning > 0) return { code: 'BUSY', whose: 'person', error: 'Your last question is still being answered.' };
    if (counts!.running >= RUNNING_PER_WORKSPACE) return { code: 'BUSY', whose: 'workspace', error: 'Your workspace has too many questions running. Try again in a minute.' };
    const usedUp = (whose: 'person' | 'workspace', error: string) => ({ code: 'DAY_USED_UP' as const, whose, new_day_at: today.end.toISOString(), error });
    if (counts!.myToday >= WRITING_PER_PERSON_A_DAY) return usedUp('person', `You have asked ${WRITING_PER_PERSON_A_DAY} times today, which is the most for one person.`);
    if (counts!.today >= WRITING_PER_WORKSPACE_A_DAY) return usedUp('workspace', `Your workspace has asked ${WRITING_PER_WORKSPACE_A_DAY} times today, which is the most for one day.`);

    const provider = workspaceWritingProvider(orgId, workspace.ai_config);
    if (!provider.ok) return { code: 'NO_PROVIDER', error: 'This workspace has no AI provider of its own that can write. An owner or admin can add one in Settings > AI configuration.' };
    if (provider.to !== question.to) return { code: 'PROVIDER_CHANGED', error: 'The AI provider of this workspace has changed. Show the person the new one before they ask.' };

    if (counts!.today === 0) await tx.delete(asked).where(and(eq(asked.org_id, orgId), lt(asked.asked_at, new Date(now - KEEP_FOR_MS))));
    await tx.insert(asked).values({
      org_id: orgId, id: question.request, user_id: userId, client_id: caller.client_id ?? '', asked_at: new Date(now), run_until: new Date(now + RUNS_FOR_MS),
    });
    return { taken: provider.resolved, until };
  });
}

function refusalOf(answer: Exclude<WritingAnswer, { outcome: 'written' }>): WritingRefusal {
  if (answer.outcome === 'NO_ANSWER') return { code: 'NO_ANSWER', error: 'The AI provider of your workspace did not answer in time or could not be reached.' };
  if (answer.outcome === 'NOT_WRITTEN') return { code: 'NOT_WRITTEN', error: 'The AI provider of your workspace gave no finished answer.' };
  const { status, why } = answer;
  return {
    code: 'PROVIDER_REFUSED', ...(status === undefined ? {} : { status }), ...(why ? { why } : {}),
    error: why === 'too_long' ? 'The text is too long for the model of your workspace.'
      : why === 'elsewhere' ? "The model your workspace chose does not run on its own Ollama server, so nothing was sent to it."
        : `The AI provider of your workspace refused the question (${status}).`,
  };
}

/** Asks once and gives the text, or the name of what stood in the way. */
export async function writeForApp(caller: Caller, question: WritingQuestion): Promise<{ text: string } | WritingRefusal> {
  if (caller.principal_kind !== 'oauth') return { code: 'NOT_FOR_YOU', error: WRITING_NOT_HERE };
  if (isHostedMode()) return { code: 'OFF', error: WRITING_OFF };
  const step = await takeQuestion(caller, question);
  if (!('taken' in step)) return step;

  const time = AbortSignal.timeout(Math.max(0, Math.floor(step.until - performance.now())));
  const answer = await askForWriting({
    resolved: step.taken, wish: question.wish, text: question.text, signal: caller.signal ? AbortSignal.any([caller.signal, time]) : time,
  });
  await db.update(connectedWritingQuestions)
    .set({ ended_at: sql`clock_timestamp()`, outcome: answer.outcome, tokens_in: answer.tokens?.in ?? null, tokens_out: answer.tokens?.out ?? null })
    .where(and(eq(connectedWritingQuestions.org_id, caller.org_id), eq(connectedWritingQuestions.id, question.request), isNull(connectedWritingQuestions.ended_at)))
    // Its time ends it. The answer was paid for and is given all the same.
    .catch(() => console.warn('[connected-writing] The end of a question could not be written down'));
  if (answer.outcome === 'written') return { text: answer.text };
  if (answer.outcome === 'NO_ANSWER') console.warn('[connected-writing] NO_ANSWER');
  else if (answer.outcome === 'NOT_WRITTEN') console.warn('[connected-writing] NOT_WRITTEN');
  else if (answer.status === undefined) console.warn('[connected-writing] PROVIDER_REFUSED before it was asked');
  else console.warn(`[connected-writing] PROVIDER_REFUSED ${logNumber(answer.status)}`);
  return refusalOf(answer);
}
