// Hours written down on tasks (lib/task-time.ts, which holds who may see and change them).
import { Hono, type Context } from 'hono';
import { boundedTextIdSchema } from '../lib/input-text.js';
import { NativeCreateError, nativeCreateKey } from '../lib/native-create.js';
import { TASK_EXPORT_RETRY_SECONDS, TaskExportError } from '../lib/task-csv-export.js';
import { exportTimeCsv } from '../lib/task-time-export.js';
import { changeTime, deleteTime, logTime, taskTime, TimeError, timeEntrySchema, timeFilters, timeQuerySchema, timeReport } from '../lib/task-time.js';
import { contentDispositionAttachment } from '../lib/impex-image.js';

export const timeRoutes = new Hono();

const invalid = (what = 'Invalid input') => new TimeError(400, 'VALIDATION_ERROR', what);

function named(c: Context, param: string, what: string): string {
  const id = boundedTextIdSchema.safeParse(c.req.param(param));
  if (!id.success) throw new TimeError(404, 'NOT_FOUND', `${what} not found`);
  return id.data;
}
async function sentEntry(c: Context) {
  const parsed = timeEntrySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw invalid();
  return parsed.data;
}
function asked(c: Context) {
  const parsed = timeQuerySchema.safeParse(c.req.query());
  if (!parsed.success) throw invalid('Invalid period or filter');
  return parsed.data;
}
function failed(c: Context, error: unknown, what: string) {
  if (error instanceof TimeError || error instanceof NativeCreateError || error instanceof TaskExportError) {
    if (error.status === 503) c.header('Retry-After', String(TASK_EXPORT_RETRY_SECONDS));
    return c.json({ error: error.message, code: error.code }, error.status);
  }
  console.error('Failed to handle hours');
  return c.json({ error: `Failed to ${what}`, code: 'INTERNAL_ERROR' }, 500);
}

// GET /api/time?scope=mine|project|everyone&from=&to=[&project_id=][&user_id=][&page=] — totals and one page of entries.
timeRoutes.get('/', async (c) => {
  try {
    return c.json(await timeReport(c.get('user'), asked(c)));
  } catch (error) {
    return failed(c, error, 'read the hours');
  }
});

// GET /api/time/filters — whose hours this person may ask for, and what they can be narrowed to.
timeRoutes.get('/filters', async (c) => {
  try {
    return c.json(await timeFilters(c.get('user')));
  } catch (error) {
    return failed(c, error, 'read the hours');
  }
});

// GET /api/time/export — every entry the same question answers with, as a CSV file.
timeRoutes.get('/export', async (c) => {
  try {
    const file = await exportTimeCsv(asked(c), c.get('user'), c.req.raw.signal);
    return new Response(file.body, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Length': String(file.size),
        'Content-Disposition': contentDispositionAttachment(file.name, '.csv'),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    // The tab was closed or the request was stopped: no failure, and nobody reads this.
    const { signal } = c.req.raw;
    if (signal.aborted && error === signal.reason) return new Response(null, { status: 499 });
    return failed(c, error, 'download the hours');
  }
});

// GET /api/time/tasks/:id — one's own hours on a task, and what each person has for those who see them.
timeRoutes.get('/tasks/:id', async (c) => {
  try {
    return c.json(await taskTime(c.get('user'), named(c, 'id', 'Task')));
  } catch (error) {
    return failed(c, error, 'read the hours');
  }
});

// POST /api/time/tasks/:id?tz= { day, minutes, note } with an Idempotency-Key — writes down one's own hours.
timeRoutes.post('/tasks/:id', async (c) => {
  try {
    const key = nativeCreateKey(c.req.header('Idempotency-Key'));
    const taskId = named(c, 'id', 'Task');
    const input = await sentEntry(c);
    if (!key) throw invalid();
    const { entry, replayed } = await logTime(c.get('user'), taskId, input, key, c.req.query('tz'));
    return c.json({ entry }, replayed ? 200 : 201);
  } catch (error) {
    return failed(c, error, 'save the hours');
  }
});

// PATCH /api/time/entries/:id?tz= { day, minutes, note } — changes one's own entry.
timeRoutes.patch('/entries/:id', async (c) => {
  try {
    const id = named(c, 'id', 'Entry');
    return c.json({ entry: await changeTime(c.get('user'), id, await sentEntry(c), c.req.query('tz')) });
  } catch (error) {
    return failed(c, error, 'save the hours');
  }
});

// DELETE /api/time/entries/:id — takes one's own entry out of sight.
timeRoutes.delete('/entries/:id', async (c) => {
  try {
    await deleteTime(c.get('user'), named(c, 'id', 'Entry'));
    return c.json({ success: true });
  } catch (error) {
    return failed(c, error, 'delete the hours');
  }
});
