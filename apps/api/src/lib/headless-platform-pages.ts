import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { env } from './env.js';
import type { McpHumanPrincipal, ResolvedMcpPrincipal } from './mcp-token.js';
import type { HumanToolContext } from './mcp-tools/human/shared.js';

const week = 7 * 86400000;
function bindingData(actor: ResolvedMcpPrincipal, binding: unknown) {
  const identity = actor.kind === 'agent'
    ? [actor.token_id === undefined ? 'legacy-employee' : 'scoped-employee',
      actor.token_id ?? actor.gateway_employees[0]?.employee_id,actor.gateway_employees[0]?.employee_id]
    : actor.kind === 'oauth' ? [actor.client_id,actor.grant_id] : [actor.token_id];
  if (!identity.every(Boolean) || (actor.kind === 'agent' && actor.gateway_employees.length !== 1)) {
    throw Error('Missing connection');
  }
  return Buffer.from(JSON.stringify([actor.org_id,actor.kind,identity,
    actor.kind === 'agent' ? actor.gateway_employees.map(e => [e.trust_level,e.unhealthy,e.disabled_tools])
      : [actor.user_id,actor.role], [...new Set(actor.scopes)].sort(),binding]));
}

function pageKey() {
  return createHmac('sha256',env.JWT_SECRET).update('workspace-page-v2').digest();
}

// Authenticated encryption keeps hidden sort coordinates and grant identifiers off the wire.
export function sealPage(actor: ResolvedMcpPrincipal, binding: unknown, value: unknown, now = Date.now()) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', pageKey(), nonce);
  cipher.setAAD(bindingData(actor,binding));
  return Buffer.concat([nonce, cipher.update(JSON.stringify([now, value])), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

export function openPage(actor: ResolvedMcpPrincipal, binding: unknown, cursor: string, now = Date.now(), ttl = week): unknown {
  if (typeof cursor !== 'string' || !cursor || cursor.length > 2048) throw Error('Invalid cursor');
  const bytes = Buffer.from(cursor, 'base64url');
  if (bytes.toString('base64url') !== cursor || bytes.length < 30) throw Error('Invalid cursor');
  const cipher = createDecipheriv('aes-256-gcm', pageKey(), bytes.subarray(0,12));
  cipher.setAAD(bindingData(actor,binding));
  cipher.setAuthTag(bytes.subarray(-16));
  const [issued, value] = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12,-16)), cipher.final()]).toString());
  if (!Number.isSafeInteger(issued) || issued > now || now - issued >= ttl) throw Error('Expired cursor');
  return value;
}

export function signPreview(actor: McpHumanPrincipal, operation: string, manifest: unknown, now = Date.now()) {
  return sealPage(actor, ['review', operation, manifest], true, now);
}

// trustedApproval must come from the review service. Never take it from tool input.
export function verifyPreview(actor: McpHumanPrincipal, operation: string, manifest: unknown,
  plan: string, trustedApproval: boolean, now = Date.now()) {
  try {
    return trustedApproval === true && openPage(actor, ['review', operation, manifest], plan, now, 600000) === true;
  } catch { return false; }
}

export function catalogPage<T extends { name:string }>(actor: ResolvedMcpPrincipal, tools: T[], cursor?: string, budget = 23000, profile = 'legacy') {
  const binding = ['catalog', profile, tools];
  const after = cursor === undefined ? undefined : openPage(actor, binding, cursor);
  const start = cursor === undefined ? 0 : tools.findIndex(t => t.name === after) + 1;
  if (cursor !== undefined && !start) throw Error('Invalid cursor');
  let bytes = 0;
  let end = start;
  while (end < tools.length) {
    bytes += Buffer.byteLength(JSON.stringify(tools[end])) + 1;
    if (bytes > budget) break;
    end++;
  }
  if (start === end && end < tools.length) throw Error('Tool too large');
  return { tools: tools.slice(start, end),
    ...(end < tools.length ? { nextCursor: sealPage(actor, binding, tools[end-1]!.name) } : {}) };
}

type Position = { updated_at:string; id:string };
type BodyPosition = { offset:number; version:string };
const query = z.object({
  status:z.string().max(64).optional(), include_completed:z.boolean().optional(), limit:z.number().int().min(1).max(50).optional(),
  filter:z.object({ status:z.string().max(64).optional(), project_id:z.string().max(256).optional() }).strict().optional(),
}).strict();
export interface TaskAdapter {
  boundedAssignedTaskPage(args: z.infer<typeof query>, ctx: HumanToolContext, after?: Position, ceiling?: string):
    Promise<{ items: Record<string, unknown>[]; next?: Position | null }>;
  taskBodyPage(ctx: HumanToolContext, id:string, field:'title'|'description', after?: BodyPosition):
    Promise<{ text:string; next?: BodyPosition } | undefined>;
}

export async function taskPage(actor: McpHumanPrincipal, raw: Record<string, unknown>, adapter: TaskAdapter) {
  if (!actor.scopes.includes('read:tasks')) throw Error('Missing task access');
  const ctx = { ...actor, principal_kind: actor.kind };
  const {cursor, ...input} = raw;
  const reply = (items: Record<string, unknown>[], next: string | null, coverage?: string) => ({
    items, page: { has_more: !!next, next_cursor: next, truncated: items.some(row => row.title_truncated === true || row.description_truncated === true)
      || ('task_id' in input && next !== null),
      ...(coverage ? { coverage } : {}) },
  });
  if ('task_id' in input) {
    const { task_id, field } = z.object({task_id:z.string().min(1).max(256), field:z.enum(['title','description'])}).strict().parse(input);
    const binding = ['task-body',task_id,field];
    const after = cursor === undefined ? undefined : openPage(actor,binding,String(cursor)) as BodyPosition;
    const row = await adapter.taskBodyPage(ctx,task_id,field,after);
    if (!row) throw Error('Task unavailable or changed');
    return reply([{text:row.text}], row.next ? sealPage(actor,binding,row.next) : null);
  }
  const args = query.parse(input);
  const binding = ['assigned-tasks',args];
  const state = cursor === undefined ? { ceiling:new Date().toISOString(), pass:0, after:undefined }
    : openPage(actor,binding,String(cursor)) as { ceiling:string; pass:number; after?:Position };
  const page = await adapter.boundedAssignedTaskPage(args, ctx, state.after, state.ceiling);
  // The follow-up scan may repeat rows. Consumers keep the newest version per ID.
  const next = page.next ? { ...state, after:page.next }
    : state.pass === 0 && state.after ? { ceiling:new Date().toISOString(), pass:1 } : null;
  return reply(page.items, next ? sealPage(actor,binding,next) : null, state.pass ? 'reconcile_by_id' : 'best_effort');
}
