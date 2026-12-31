import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { notificationTypeEnum, spaceTypeEnum, taskStatusEnum, wikiPageTypeEnum } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { oauthWellKnownRoutes } from '../src/routes/oauth-mcp.js';
import { canonicalizeOAuthMcpResource } from '../src/lib/oauth-mcp.js';
import { HUMAN_TOOLS, HUMAN_READ_TOOLS, HUMAN_WRITE_TOOLS } from '../src/lib/mcp-tools/human/registry.js';
import {
  CORE_HUMAN_TOOL_NAMES,
  WORK_HUMAN_TOOL_NAMES,
  filterHumanCatalogByProfile,
  parseMcpToolProfile,
} from '../src/lib/mcp-tool-profiles.js';

const here = dirname(fileURLToPath(import.meta.url));
const apiIndexSource = readFileSync(resolve(here, '..', 'src', 'index.ts'), 'utf8');
const mcpAccessPageSource = readFileSync(
  resolve(here, '..', '..', 'web', 'src', 'app', '(app)', 'settings', 'mcp-access', 'page.tsx'),
  'utf8',
);

function createApp() {
  const app = new Hono();
  app.route('/api/mcp/v1', mcpServerV1Routes);
  app.route('/.well-known', oauthWellKnownRoutes);
  return app;
}

describe('direct Personal MCP interop and discovery', () => {
  for (const [name, args, values] of [
    ['inbox_list', { type: 'unknown' }, notificationTypeEnum.enumValues],
    ['list_my_tasks', { status: 'unknown' }, taskStatusEnum.enumValues],
    ['list_my_tasks', { filter: { status: 'unknown' } }, taskStatusEnum.enumValues],
    ['space_list', { type: 'unknown' }, spaceTypeEnum.enumValues],
    ['memory_list', { type: 'unknown' }, wikiPageTypeEnum.enumValues],
  ] as const) {
    test(`${name} names the allowed filters for ${JSON.stringify(args)}`, async (t) => {
      const unexpected = () => { throw new Error('Unexpected database query'); };
      t.mock.method(db, 'select', unexpected);
      t.mock.method(db, 'execute', unexpected);
      const person = { org_id: 'workspace', user_id: 'person', role: 'member' as const };
      const call = (scopes: string[]) => HUMAN_TOOLS[name]!(args, { ...person, scopes });
      assert.match((await call([])).content[0]!.text, /Missing MCP scope/);
      const result = await call(['read:workspace', 'read:messages', 'read:tasks', 'read:wiki']);
      assert.equal(result.isError, true);
      assert.equal(result.content[0]!.text, `${'type' in args ? 'type' : 'status'} must be one of ${values.join(', ')}`);
    });
  }

  test('memory_write validates type, keeps validation order, and defaults absent type to fact', async (t) => {
    const executed: unknown[] = [];
    t.mock.method(db, 'execute', (async (query: unknown) => {
      executed.push(query);
      return { rows: [] };
    }) as typeof db.execute);
    const member = { org_id: 'workspace', user_id: 'person', role: 'member' as const, scopes: ['write:wiki'] };
    const expectedTypeError = `type must be one of ${wikiPageTypeEnum.enumValues.join(', ')}`;

    // Scope, guest, title and body checks run before type validation.
    const noScope = await HUMAN_TOOLS.memory_write!({ title: 'Note', body: 'Body', type: 'memo' }, { ...member, scopes: [] });
    assert.equal(noScope.isError, true);
    assert.match(noScope.content[0]!.text, /Missing MCP scope/);

    const guest = await HUMAN_TOOLS.memory_write!({ title: 'Note', body: 'Body', type: 'memo' }, { ...member, role: 'guest' });
    assert.equal(guest.isError, true);
    assert.doesNotMatch(guest.content[0]!.text, /type must be one of/);

    const noTitle = await HUMAN_TOOLS.memory_write!({ body: 'Body', type: 'memo' }, member);
    assert.equal(noTitle.isError, true);
    assert.match(noTitle.content[0]!.text, /title/);

    const noBody = await HUMAN_TOOLS.memory_write!({ title: 'Note', type: 'memo' }, member);
    assert.equal(noBody.isError, true);
    assert.match(noBody.content[0]!.text, /body/);

    // Invalid types return the allowed values and never write to the database.
    for (const badType of ['memo', '']) {
      const invalid = await HUMAN_TOOLS.memory_write!({ title: 'Note', body: 'Body', type: badType }, member);
      assert.equal(invalid.isError, true);
      assert.equal(invalid.content[0]!.text, expectedTypeError);
    }
    assert.equal(executed.length, 0);

    // Absent type defaults to 'fact'; valid types pass through.
    const absent = await HUMAN_TOOLS.memory_write!({ title: 'Default fact', body: 'Body' }, member);
    assert.notEqual(absent.isError, true);
    assert.equal(executed.length, 1);
    assert.ok(((executed[0] as { queryChunks?: unknown[] }).queryChunks ?? []).includes('fact'));

    const valid = await HUMAN_TOOLS.memory_write!({ title: 'Explicit decision', body: 'Body', type: 'decision' }, member);
    assert.notEqual(valid.isError, true);
    assert.equal(executed.length, 2);
    assert.ok(((executed[1] as { queryChunks?: unknown[] }).queryChunks ?? []).includes('decision'));
  });

  test('GET and DELETE on /api/mcp/v1 return honest 405 Method Not Allowed with Allow: POST', async () => {
    const app = createApp();

    const getRes = await app.request('/api/mcp/v1', { method: 'GET' });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('Allow'), 'POST');
    assert.equal(((await getRes.json()) as any).error.code, 'method_not_allowed');

    // Stateless endpoint must not fabricate a 204 session teardown.
    const delRes = await app.request('/api/mcp/v1', { method: 'DELETE' });
    assert.equal(delRes.status, 405);
    assert.equal(delRes.headers.get('Allow'), 'POST');
    assert.equal(((await delRes.json()) as any).error.code, 'method_not_allowed');
  });

  test('every other method on /api/mcp/v1 answers 405 with Allow: POST too, not a sign-in error', async () => {
    const app = createApp();
    // What follows in the server: everything else under /api asks for a sign-in.
    app.use('/api/*', async (c) => c.json({ error: 'Unauthorized' }, 401));
    for (const method of ['PUT', 'PATCH', 'HEAD', 'REPORT']) {
      const res = await app.request('/api/mcp/v1', { method, ...(method === 'PUT' || method === 'PATCH' ? { body: '{}', headers: { 'content-type': 'application/json' } } : {}) });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get('Allow'), 'POST', method);
      if (method !== 'HEAD') assert.equal(((await res.json()) as any).error.code, 'method_not_allowed', method);
    }
    assert.notEqual((await app.request('/api/mcp/v1', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status, 405);
  });

  test('RFC 9728 protected resource metadata serves root and path-specific MCP routes', async () => {
    const app = createApp();

    const rootRes = await app.request('/.well-known/oauth-protected-resource');
    assert.equal(rootRes.status, 200);
    const rootJson = await rootRes.json() as Record<string, any>;

    const v1Res = await app.request('/.well-known/oauth-protected-resource/api/mcp/v1');
    assert.equal(v1Res.status, 200);
    const v1Json = await v1Res.json() as Record<string, any>;
    assert.deepEqual(v1Json, rootJson);
    assert.ok(String(v1Json.resource).endsWith('/api/mcp/v1'));
    assert.deepEqual(v1Json.token_endpoint_auth_methods_supported, ['none']);

    const hermesRes = await app.request('/.well-known/oauth-protected-resource/api/mcp/hermes/v1');
    assert.equal(hermesRes.status, 200);
    const hermesJson = await hermesRes.json() as Record<string, any>;
    assert.ok(String(hermesJson.resource).endsWith('/api/mcp/hermes/v1'));
    assert.deepEqual(hermesJson.authorization_servers, rootJson.authorization_servers);
  });

  test('focused toolset profiles contain only real tools and never expand authorization', () => {
    assert.equal(parseMcpToolProfile(undefined), 'full');
    assert.equal(parseMcpToolProfile('core'), 'core');
    assert.equal(parseMcpToolProfile('WORK'), 'work');
    assert.equal(parseMcpToolProfile('unknown'), 'full');

    // Every tool named in core/work presets must exist in HUMAN_TOOLS.
    for (const name of CORE_HUMAN_TOOL_NAMES) {
      assert.ok(name in HUMAN_TOOLS, `CORE_HUMAN_TOOL_NAMES contains unknown tool: ${name}`);
    }
    for (const name of WORK_HUMAN_TOOL_NAMES) {
      assert.ok(name in HUMAN_TOOLS, `WORK_HUMAN_TOOL_NAMES contains unknown tool: ${name}`);
    }
    assert.ok(CORE_HUMAN_TOOL_NAMES.size <= 35, 'core preset should remain compact');
    assert.ok(WORK_HUMAN_TOOL_NAMES.size > CORE_HUMAN_TOOL_NAMES.size);

    const allTools = Object.keys(HUMAN_TOOLS).map((name) => ({ name }));
    const coreFiltered = filterHumanCatalogByProfile(allTools, 'core');
    const workFiltered = filterHumanCatalogByProfile(allTools, 'work');
    const fullFiltered = filterHumanCatalogByProfile(allTools, 'full');
    assert.equal(coreFiltered.length, CORE_HUMAN_TOOL_NAMES.size);
    assert.equal(workFiltered.length, WORK_HUMAN_TOOL_NAMES.size);
    assert.equal(fullFiltered.length, allTools.length);

    // Filtering a read-only authorized catalog must never leak write tools.
    const readOnlyAuthorized = [...HUMAN_READ_TOOLS].map((name) => ({ name }));
    const readOnlyCore = filterHumanCatalogByProfile(readOnlyAuthorized, 'core');
    for (const tool of readOnlyCore) {
      assert.equal(HUMAN_WRITE_TOOLS.has(tool.name), false, `write tool leaked into read-only core: ${tool.name}`);
    }
  });

  test('CORS exposeHeaders includes WWW-Authenticate and Mcp-Session-Id', () => {
    assert.match(apiIndexSource, /WWW-Authenticate/);
    assert.match(apiIndexSource, /Mcp-Session-Id/);
  });

  test('Personal AI connections lists the six clients and explains that connections do not answer mentions', () => {
    for (const required of [
      "name: 'ChatGPT web'",
      "name: 'ChatGPT desktop'",
      "name: 'Claude Desktop'",
      "name: 'Cursor / Grok Build editor'",
      "name: 'Grok Build terminal'",
      "name: 'T3 Code'",
      'This connection does not answer @mentions in Deft.',
    ]) {
      assert.ok(
        mcpAccessPageSource.includes(required),
        `mcp-access/page.tsx missing expected onboarding content: ${required}`,
      );
    }
  });

  test('OAuth resource canonicalization accepts canonical and valid ?profile=core|work|full URLs while rejecting unknown params or origins', () => {
    const canonical = 'https://workspace.example.test/api/mcp/v1';

    assert.equal(canonicalizeOAuthMcpResource(undefined, canonical), canonical);
    assert.equal(canonicalizeOAuthMcpResource(canonical, canonical), canonical);
    assert.equal(canonicalizeOAuthMcpResource(`${canonical}?profile=core`, canonical), canonical);
    assert.equal(canonicalizeOAuthMcpResource(`${canonical}?profile=work`, canonical), canonical);
    assert.equal(canonicalizeOAuthMcpResource(`${canonical}?profile=full`, canonical), canonical);

    // Reject unknown profiles, extra query params, fragments (including empty trailing #), credentials, paths, and foreign origins
    assert.equal(canonicalizeOAuthMcpResource(`${canonical}?profile=admin`, canonical), null);
    assert.equal(canonicalizeOAuthMcpResource(`${canonical}?profile=core&extra=1`, canonical), null);
    assert.equal(canonicalizeOAuthMcpResource(`${canonical}?foo=bar`, canonical), null);
    assert.equal(canonicalizeOAuthMcpResource(`${canonical}#frag`, canonical), null);
    assert.equal(canonicalizeOAuthMcpResource(`${canonical}#`, canonical), null);
    assert.equal(canonicalizeOAuthMcpResource(`${canonical}?profile=core#`, canonical), null);
    assert.equal(canonicalizeOAuthMcpResource('https://user:pass@workspace.example.test/api/mcp/v1?profile=core', canonical), null);
    assert.equal(canonicalizeOAuthMcpResource('https://evil.example.test/api/mcp/v1?profile=core', canonical), null);
    assert.equal(canonicalizeOAuthMcpResource('https://workspace.example.test/api/mcp/v2?profile=core', canonical), null);
  });
});
