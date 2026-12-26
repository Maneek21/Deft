// Sign-offs of a task (lib/task-sign-offs.ts holds the rules). Mounted at
// /api/tasks. Every route answers 404 for a task the caller cannot open.
//
// GET  /:id/sign-offs                       -> { requests, can_ask }, oldest first
// GET  /:id/sign-offs/people                -> { people }: who can be asked
// POST /:id/sign-offs                       { person_id, file_id?, note? }
// POST /:id/sign-offs/:signOffId/answer     { answer, version, comment? }
// POST /:id/sign-offs/:signOffId/take-back
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { jsonBody, noBodyOrJson } from '../lib/request-body.js';
import { answerSignOff, askForSignOff, listPeopleToAsk, listSignOffs, SignOffError, takeBackSignOff } from '../lib/task-sign-offs.js';

export const taskSignOffRoutes = new Hono();

const MAX_TEXT = 2000;
const idSchema = z.string().trim().min(1).max(200);
const askSchema = z.object({ person_id: idSchema, file_id: idSchema.nullish(), note: z.string().max(MAX_TEXT).nullish() }).strict();
const answerSchema = z.discriminatedUnion('answer', [
  z.object({ answer: z.literal('signed_off'), version: idSchema }).strict(),
  z.object({ answer: z.literal('changes_wanted'), version: idSchema, comment: z.string().trim().min(1).max(MAX_TEXT) }).strict(),
]);
const INVALID = { error: 'Invalid input', code: 'VALIDATION_ERROR' } as const;

async function answered(c: Context, work: () => Promise<Response>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof SignOffError) return c.json({ error: error.message, code: error.code }, error.status);
    console.error('[task-sign-offs] a request failed');
    return c.json({ error: 'That did not work. Try again.', code: 'INTERNAL_ERROR' }, 500);
  }
}

taskSignOffRoutes.get('/:id/sign-offs', (c) => answered(c, async () => c.json(await listSignOffs(c.get('user'), c.req.param('id')))));

taskSignOffRoutes.get('/:id/sign-offs/people', (c) => answered(c, async () => c.json({ people: await listPeopleToAsk(c.get('user'), c.req.param('id')) })));

taskSignOffRoutes.post('/:id/sign-offs', (c) => answered(c, async () => {
  const parsed = askSchema.safeParse(await jsonBody(c));
  if (!parsed.success) return c.json(INVALID, 400);
  return c.json(await askForSignOff(c.get('user'), c.req.param('id'), parsed.data), 201);
}));

taskSignOffRoutes.post('/:id/sign-offs/:signOffId/answer', (c) => answered(c, async () => {
  const parsed = answerSchema.safeParse(await jsonBody(c));
  if (!parsed.success) return c.json(INVALID, 400);
  await answerSignOff(c.get('user'), c.req.param('id'), c.req.param('signOffId'), parsed.data);
  return c.json({ success: true });
}));

taskSignOffRoutes.post('/:id/sign-offs/:signOffId/take-back', (c) => answered(c, async () => {
  if (!await noBodyOrJson(c)) return c.json(INVALID, 400);
  await takeBackSignOff(c.get('user'), c.req.param('id'), c.req.param('signOffId'));
  return c.json({ success: true });
}));
