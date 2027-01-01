import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { contentFreeErrorHandler } from '../src/lib/content-free-error-handler.js';
import { documentRoutes } from '../src/routes/documents.js';
import { messageRoutes } from '../src/routes/messages.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

test('text writes reject a null character with a validation response', { skip: !safeTestDatabaseUrl() }, async t => {
  const ws = await createAgentAccessWorkspace('Text inputs');
  t.after(async () => { try { await ws.drop(); } finally { await closeDb(); } });
  const id = await ws.person('Ada', 'owner');
  const space = await ws.room('private', [id]);
  const message = await ws.say(space, id);
  const task = await ws.task(id);
  const { driveId, documentId } = await ws.commentedDocument(id, [id]);
  const app = new Hono();
  app.onError(contentFreeErrorHandler);
  app.use('*', async (c, next) => {
    c.set('user' as never, { id, org_id: ws.orgId, role: 'owner' } as never);
    await next();
  });
  app.route('/api/messages', messageRoutes);
  app.route('/api/tasks', taskRoutes);
  app.route('/api/documents', documentRoutes);
  const text = 'left\0right';
  const cases: [string, string, object][] = [
    ['POST', `messages/${space}`, { content: text }],
    ['PATCH', `messages/${message}`, { content: text }],
    ['POST', `messages/${message}/reactions`, { emoji: text }],
    ['POST', 'tasks', { project_id: ws.projectId, title: text }],
    ['POST', `tasks/project/${ws.projectId}`, { title: 'Title', description: text }],
    ['PATCH', `tasks/${task}`, { description: text }],
    ['PATCH', `tasks/${task}`, { title: text }],
    ['POST', `tasks/${task}/comments`, { content: text }],
    ['POST', `tasks/${task}/reactions`, { emoji: text }],
    ['POST', 'documents', { drive_id: driveId, title: text }],
    ['PATCH', `documents/${documentId}`, { title: text }],
  ];
  for (const [method, path, body] of cases) {
    await t.test(`${method} ${path.split('/')[0]} ${Object.keys(body).join(', ')}`, async () => {
      const res = await app.request(`/api/${path}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(res.status, 400);
      const answer = await res.json() as { code: string; error: string };
      assert.equal(answer.code, 'VALIDATION_ERROR');
      assert.doesNotMatch(answer.error, /left|right/);
    });
  }
});
