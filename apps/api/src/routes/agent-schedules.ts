/**
 * Schedules that start an agent (lib/agent-schedules.ts, which decides who may
 * do what).
 *   GET    /api/agent-schedules?agent_employee_id=  - an agent's schedules, and the rooms one can use
 *   GET    /api/agent-schedules/agents              - the caller's own agents that can have schedules
 *   POST   /api/agent-schedules                     - create
 *   PATCH  /api/agent-schedules/:id                 - edit
 *   POST   /api/agent-schedules/:id/pause | resume | run | keep-going
 *   DELETE /api/agent-schedules/:id
 */
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AgentScheduleRow } from '@deft/db/agent-schedules';
import {
  createSchedule, deleteSchedule, editSchedule, keepScheduleGoing, listSchedules, ownScheduledAgents, pauseSchedule, resumeSchedule, runScheduleNow, ScheduleRefusal,
} from '../lib/agent-schedules.js';
import { boundedTextIdSchema } from '../lib/input-text.js';
import { isValidTimezone } from '../lib/task-dates.js';

export const agentScheduleRoutes = new Hono();

const repeats = z.discriminatedUnion('repeats', [
  z.object({ repeats: z.literal('daily') }).transform((value) => ({ ...value, weekdays: null, month_day: null })),
  z.object({ repeats: z.literal('weekly'), weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7) })
    .transform((value) => ({ ...value, weekdays: [...new Set(value.weekdays)].sort(), month_day: null })),
  z.object({ repeats: z.literal('monthly'), month_day: z.number().int().min(1).max(31) }).transform((value) => ({ ...value, weekdays: null })),
]);
const fields = z.object({
  space_id: boundedTextIdSchema,
  prompt: z.string().trim().min(1).max(4000),
  time_of_day: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timezone: z.string().max(100).refine(isValidTimezone),
  webhook_id: boundedTextIdSchema.nullish(),
});
const createSchema = z.intersection(fields.extend({ agent_employee_id: boundedTextIdSchema }), repeats);
/** The days are changed together with how often it repeats, never alone. */
const editSchema = z.union([
  z.intersection(fields.partial(), repeats),
  fields.partial().extend({ repeats: z.undefined().optional(), weekdays: z.undefined().optional(), month_day: z.undefined().optional() }),
]);

const INVALID = { error: 'Check the prompt, the room, the days and the time.', code: 'VALIDATION_ERROR' } as const;
const personOf = (c: Context) => ({ userId: c.get('user').id, orgId: c.get('user').org_id });

/** Runs a request; a refusal is answered with its reason. */
async function answer(c: Context, work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof ScheduleRefusal) return c.json({ error: err.message, code: err.code }, err.status);
    console.error('[agent-schedules] request failed');
    return c.json({ error: 'The schedule could not be changed. Try again.', code: 'INTERNAL_ERROR' }, 500);
  }
}

agentScheduleRoutes.get('/', (c) => answer(c, async () => {
  const id = boundedTextIdSchema.safeParse(c.req.query('agent_employee_id'));
  if (!id.success) return c.json(INVALID, 400);
  return c.json(await listSchedules(personOf(c), id.data));
}));

agentScheduleRoutes.get('/agents', (c) => answer(c, async () => c.json({ agents: await ownScheduledAgents(personOf(c)) })));

const saved = (c: Context, row: AgentScheduleRow, status: 200 | 201 = 200) =>
  c.json({ schedule: { id: row.id, status: row.status, next_run_at: row.next_run_at, ends_at: row.ends_at } }, status);

agentScheduleRoutes.post('/', (c) => answer(c, async () => {
  const parsed = createSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(INVALID, 400);
  const { agent_employee_id: agentId, ...schedule } = parsed.data;
  return saved(c, await createSchedule(personOf(c), agentId, schedule), 201);
}));

agentScheduleRoutes.patch('/:id', (c) => answer(c, async () => {
  const parsed = editSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(INVALID, 400);
  return saved(c, await editSchedule(personOf(c), c.req.param('id')!, parsed.data));
}));

for (const [action, run] of [
  ['pause', pauseSchedule], ['resume', resumeSchedule], ['run', runScheduleNow], ['keep-going', keepScheduleGoing],
] as const) {
  agentScheduleRoutes.post(`/:id/${action}`, (c) => answer(c, async () => saved(c, await run(personOf(c), c.req.param('id')!))));
}

agentScheduleRoutes.delete('/:id', (c) => answer(c, async () => {
  await deleteSchedule(personOf(c), c.req.param('id')!);
  return c.json({ deleted: true });
}));
