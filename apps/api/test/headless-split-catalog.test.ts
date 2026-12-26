import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { REMOTE_MCP_READ_SCOPES, REMOTE_MCP_WRITE_SCOPES, REMOTE_MCP_SCOPES } from '../src/lib/oauth-mcp.js';

const broad = [...REMOTE_MCP_READ_SCOPES, ...REMOTE_MCP_WRITE_SCOPES];
const profiles = {
  member: broad,
  admin: broad,
  guest: [...REMOTE_MCP_READ_SCOPES],
  tasks: ['read:tasks', 'write:tasks'],
  employee: [...REMOTE_MCP_SCOPES],
  apps: [...REMOTE_MCP_SCOPES],
  private: ['read:workspace', 'read:app-private-resources'],
};
function fingerprint(text: string) {
  return [Buffer.byteLength(text), createHash('sha256').update(text).digest('hex')];
}

// Keep the HTTP handler, schema transforms, sorting and serialization real.
// Supply only fixture identities, private availability and in-memory event sinks.
async function catalogRoutes(t: TestContext) {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const route = context.parentURL?.endsWith('/routes/mcp-server-v1.ts');
      const privateTools = context.parentURL?.endsWith('/lib/app-private-mcp-dispatch.ts');
      let fixture = '';
      if (route && specifier === '../lib/mcp-token.js') {
        fixture = 'export const resolveMcpPrincipal = async () => globalThis.catalogPrincipal;';
      } else if (route && specifier === '../lib/oauth-mcp.js') {
        fixture = 'export const auditOAuth = async () => {};';
      } else if (route && specifier === '../lib/db.js') {
        fixture = 'export const db = { insert: () => ({values: async () => {}}), execute: async () => {} };';
      } else if (privateTools && specifier === './mcp-token.js') {
        fixture = 'export const firstClassMcpAuthentication = principal => principal;';
      } else if (privateTools && specifier === './app-private-mcp-authority.js') {
        fixture = 'export const privateMcpEnabled = () => true;';
      } else if (context.parentURL?.endsWith('/mcp-tools/installed-apps.ts') && specifier === '../app-installed-tool-discovery.js') {
        fixture = "export const installedToolSchemas = async () => [{ name: 'installed_fixture' }];";
      } else if (/\/(mcp-server-v1|catalog)\.ts$/.test(context.parentURL ?? '') && specifier.endsWith('/workspace-apps.js')) {
        fixture = 'export const workspaceHasApps = async () => globalThis.catalogHasApps !== false;';
      }
      if (!fixture) return nextResolve(specifier, context);
      const real = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href;
      const source = 'export * from ' + JSON.stringify(real) + ';' + fixture;
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    },
  });
  t.after(() => { hooks.deregister(); Reflect.deleteProperty(globalThis, 'catalogPrincipal'); Reflect.deleteProperty(globalThis, 'catalogHasApps'); });
  const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');
  return mcpServerV1Routes;
}

test('each setup choice exposes its promised tools through the suggested URL', async t => {
  const routes = await catalogRoutes(t);
  // Evaluate the guide's actual choices and URL selection without loading React or a browser.
  const page = readFileSync(new URL('../../web/src/app/(app)/settings/mcp-access/page.tsx', import.meta.url), 'utf8');
  const between = (start: string, end: string) => page.slice(page.indexOf(start), page.indexOf(end, page.indexOf(start)));
  const source = [
    between('const READ_SCOPES', 'type ClientId'),
    between('const PRESETS:', 'const CONTEXT_PACKET_CARDS'),
    'PRESETS.map(({ id: accessPreset, scopes: customScopes }) => {',
    between('const selectedScopes =', 'const load ='),
    between('const endpointForConfig =', 'const tokenForConfig ='),
    'return { id: accessPreset, scopes: selectedScopes, url: setupEndpointForConfig }; })',
  ].join('\n');
  const choices: { id: string; scopes: string[]; url: string }[] = runInNewContext(
    ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
    { guest: false, diagnostics: null, endpoint: 'https://example.test/api/mcp/v1', useMemo: (fn: () => unknown) => fn() },
  );
  const reads = ['document_get', 'memory_recall', 'wiki_search', 'task_get', 'messages_recent',
    'calendar_list', 'module_record_get', 'module_record_query'];
  const tasks = ['task_create', 'task_update', 'task_bulk_update', 'comment_on_task'];
  const records = ['module_record_create', 'module_record_update', 'module_record_bulk_create'];
  const collaborate = [...reads, ...tasks, ...records, 'send_message', 'wiki_upsert', 'memory_write'];
  const promised: Record<string, string[]> = {
    read: reads,
    work: collaborate,
    apps: ['task_get', ...tasks, ...records, 'module_record_get', 'module_record_archive',
      'capability_list', 'app_binding_invoke', 'app_run_get'],
    operate: [...collaborate, 'document_create', 'document_edit', 'note_archive', 'calendar_event_create',
      'calendar_event_update', 'calendar_event_cancel', 'inbox_mark_read', 'approval_approve', 'approval_reject',
      'project_create', 'project_update', 'agent_employee_update_state'],
    custom: reads,
  };
  assert.deepEqual(Array.from(choices, choice => choice.id).sort(), Object.keys(promised).sort());
  const missing: string[] = [];
  for (const { id, scopes, url } of choices) {
    Object.assign(globalThis, { catalogPrincipal: { org_id: 'org', user_id: 'user', role: 'admin', kind: 'oauth', scopes } });
    const response = await routes.request('/' + new URL(url).search, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const { result } = await response.json() as { result: { tools: { name: string }[] } };
    const names = new Set(result.tools.map(tool => tool.name));
    for (const tool of promised[id]!) if (!names.has(tool)) missing.push(id + ': ' + tool);
    if (id === 'read' || id === 'custom') assert.equal(names.has('wiki_upsert'), false);
  }
  assert.deepEqual(missing, []);
});

test('workspace capabilities track discovery, larger profiles and missing permissions on both transports', async t => {
  const routes = await catalogRoutes(t);
  const uploads = ['drive_upload_prepare', 'drive_upload_finalize'];
  for (const [kind, role, scopes] of [
    ['oauth', 'admin', broad], ['oauth', 'member', broad], ['human', 'member', ['read:workspace', 'read:wiki', 'write:wiki']],
    ['oauth', 'guest', broad], ['human', 'guest', ['read:workspace']],
    ['human', 'member', ['read:workspace', 'read:app-private-resources']],
  ] as const) {
    Object.assign(globalThis, { catalogPrincipal: { org_id: 'org', user_id: 'user', token_id: 'fixture', kind, role, scopes } });
    for (const legacy of [false, true]) {
      for (const profile of ['core', 'work', 'full']) {
        async function request(method: string, params = {}) {
          const response = await routes.request((legacy ? '/' + method : '/') + '?profile=' + profile, {
            method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
            body: JSON.stringify(legacy ? params : { jsonrpc: '2.0', id: 1, method, params }),
          });
          assert.equal(response.status, 200);
          const body = await response.json() as any;
          return legacy ? body : body.result;
        }
        const list = await request('tools/list');
        const names = list.tools.map((tool: { name: string }) => tool.name);
        const call = await request('tools/call', { name: 'workspace_capabilities', arguments: {} });
        const report = JSON.parse(call.content[0].text);
        assert.deepEqual(report.available_tools, names, role + ' ' + profile);
        assert.equal(report.profile, profile);
        assert.doesNotMatch(report.ui_only.join(' '), /upload/i);
        assert.equal(names.includes('agent_employee_update_state'), role === 'admin' && profile === 'full');
        assert.equal(names.includes('installed_fixture'), kind === 'human' && profile === 'full');
        assert.equal(names.includes('app_private_resource_read'), profile === 'full' && scopes.some(s => s === 'read:app-private-resources'));
        if (role === 'guest') {
          const upgrades = Object.values(report.additional_tools_by_profile).flat();
          for (const tool of [
            'memory_write', 'project_create', 'module_record_get', 'capability_list',
            'approval_list', 'approval_get', 'approval_approve', 'approval_reject',
          ]) {
            assert.ok(!names.includes(tool) && !upgrades.includes(tool) && !(tool in report.requires_permission), tool);
          }
        }
        if (profile === 'core') assert.ok(report.additional_tools_by_profile.work.includes('drive_list'));
        for (const tool of uploads) {
          const granted = scopes.some(s => s === 'write:workspace');
          assert.equal(names.includes(tool), granted && profile === 'full');
          assert.equal(report.additional_tools_by_profile.full?.includes(tool) ?? false, granted && profile !== 'full');
          if (!granted) assert.match(report.requires_permission[tool], /write:workspace/);
        }
        if (scopes.some(s => s === 'write:wiki') && profile !== 'full') {
          assert.ok(report.additional_tools_by_profile.full.includes('wiki_upsert'));
        }
      }
    }
  }
});

test('without an App its tools are not listed, and the next list has them once there is one', async t => {
  const routes = await catalogRoutes(t);
  const { APP_TOOL_NAMES } = await import('../src/lib/agent-tools.js');
  for (const [kind, role] of [['oauth', 'member'], ['oauth', 'admin'], ['agent', 'member'], ['oauth', 'guest']] as const) {
    Object.assign(globalThis, { catalogPrincipal: { org_id: 'org', user_id: 'user', token_id: 'fixture', kind, role, scopes: [...REMOTE_MCP_SCOPES],
      gateway_employees: [{ employee_id: 'employee', disabled_tools: [] }] } });
    const rpc = async (method: string, params = {}) => (await (await routes.request('/', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })).json() as any);
    const list = async (hasApps: boolean) => {
      Object.assign(globalThis, { catalogHasApps: hasApps });
      const { tools } = (await rpc('tools/list')).result;
      const report = kind === 'agent' ? null : JSON.parse((await rpc('tools/call', { name: 'workspace_capabilities', arguments: {} })).result.content[0].text);
      return { tools, names: tools.map((tool: { name: string }) => tool.name) as string[], report };
    };
    const without = await list(false), withApp = await list(true);
    if (role === 'guest') {
      assert.deepEqual(without, withApp, 'a guest is not told whether there is an App');
      continue;
    }
    const label = `${kind} ${role}`;
    assert.deepEqual(without.names, withApp.names.filter((name) => !APP_TOOL_NAMES.has(name)), label);
    assert.ok(withApp.names.includes('module_list') && withApp.names.includes('capability_list'), label);
    assert.ok(without.names.includes('app_run_get'), label);
    t.diagnostic(`${label}: ${without.names.length} of ${withApp.names.length} tools, ${Math.round(JSON.stringify(without.tools).length / 4)} of ${Math.round(JSON.stringify(withApp.tools).length / 4)} tokens`);
    if (!without.report) continue;
    assert.deepEqual(without.report.available_tools, without.names, label);
    assert.match(without.report.app_tools, /No App is installed/);
    assert.equal('app_tools' in withApp.report, false);
    for (const name of APP_TOOL_NAMES) assert.equal(name in without.report.requires_permission, false, name);
  }
});

test('personal and employee catalogs retain their wire order and report only listed capabilities', async t => {
  const mcpServerV1Routes = await catalogRoutes(t);
  const human = await import('../src/lib/mcp-tools/human.js');
  const { toolSchemas } = await import('../src/lib/mcp-tools/index.js');
  const employee = JSON.stringify(toolSchemas);
  const snapshot: Record<string, unknown> = {};
  for (const [name, scopes] of Object.entries(profiles)) {
    const principal = {
      org_id: 'org', user_id: 'user', token_id: 'fixture', scopes,
      role: name === 'admin' || name === 'guest' ? name : 'member',
      kind: name === 'employee' ? 'agent' : 'oauth',
      gateway_employees: [{ employee_id: 'employee', disabled_tools: [] }],
    };
    Object.assign(globalThis, { catalogPrincipal: principal });
    async function rpc(method: string, params = {}) {
      const start = performance.now();
      const response = await mcpServerV1Routes.request('/', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const text = await response.text();
      const elapsed = performance.now() - start;
      assert.equal(response.status, 200, name + ' ' + method);
      assert.ok(JSON.parse(text).result);
      t.diagnostic(JSON.stringify({ name, method, bytes: Buffer.byteLength(text), ms: elapsed }));
      return text;
    }
    const list = await rpc('tools/list');
    const listed: {
      name: string;
      inputSchema: { properties: Record<string, { type?: string }>; required?: string[] };
    }[] = JSON.parse(list).result.tools;
    const names = listed.map(tool => tool.name);
    assert.deepEqual(names, [...names].sort());
    // Employees may answer an active request without an explicit work item.
    // A personal edit never takes an employee's work item.
    for (const { name: tool, inputSchema } of listed) {
      if (tool !== 'document_edit' && tool !== 'sheet_write_cells') continue;
      assert.equal(Object.hasOwn(inputSchema.properties, 'work_item_id'), name === 'employee', name + ' ' + tool);
      assert.ok(!inputSchema.required?.includes('work_item_id'), name + ' ' + tool);
    }
    assert.equal(names.includes('app_private_resource_read'), name === 'private');
    for (const tool of ['drive_upload_prepare', 'drive_upload_finalize']) {
      assert.equal(names.includes(tool), name !== 'employee' && scopes.some(scope => scope === 'write:workspace'), name + ' ' + tool);
    }
    for (const tool of ['renew_work_lease', 'cancel_work_lease', 'work_record_get', 'work_record_upsert',
      'request_external_decision', 'report_external_outcome']) {
      assert.equal(names.includes(tool), name === 'employee', name + ' ' + tool);
    }
    const capabilities = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
    const workspace = names.includes('workspace_capabilities') && name !== 'employee'
      ? await rpc('tools/call', { name: 'workspace_capabilities', arguments: {} }) : null;
    if (workspace) {
      const report = JSON.parse(JSON.parse(workspace).result.content[0].text);
      assert.deepEqual(report.available_tools, names, name);
    }
    snapshot[name] = [names.length, ...fingerprint(list), ...fingerprint(JSON.stringify(JSON.parse(capabilities).result.capabilities)),
      ...(workspace ? fingerprint(workspace) : [])];
  }
  assert.equal(JSON.stringify(toolSchemas), employee);
  const { HUMAN_TOOLS: tools, HUMAN_TOOL_SCOPES, HUMAN_READ_TOOLS, HUMAN_WRITE_TOOLS } = human;
  assert.equal(tools.wiki_search, tools.memory_recall);
  assert.deepEqual(Object.keys(tools).filter(name => name.startsWith('agent_employee_')),
    ['agent_employee_list', 'agent_employee_get', 'agent_employee_update_state']);
  const ctx = { org_id: 'org', user_id: 'user', role: 'member' as const, scopes: [] };
  const responses = [];
  for (const name of ['task_get', 'note_get', 'native_mentions_search', 'calendar_list', 'space_list', 'workspace_capabilities']) {
    const result = await tools[name]!({}, ctx);
    assert.equal(result.isError, true);
    responses.push(result);
  }
  snapshot.legacy = fingerprint(JSON.stringify([Object.keys(human).sort(), Object.keys(tools), HUMAN_TOOL_SCOPES,
    [...HUMAN_READ_TOOLS], [...HUMAN_WRITE_TOOLS], responses, human.buildHumanToolSchemas([]), employee]));
  // Count, list bytes/hash, initialize capabilities bytes/hash, then workspace result bytes/hash when listed.
  assert.deepEqual(snapshot, {
    member: [98, 82863, 'a6ec4cfe4add571274625acfa61f079cf3bc3261889d42c78c361e1afceeafdf', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 3859, '4c597a97d57528590889393a03f475fa6c68199373025b1db7551d0604ad342b'],
    admin: [99, 83467, 'bfd425499534525f7649fd0a7a219d9d46007cae47e5fba6663ebc30476d1e10', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 3890, '30d780fa9a89615ec5543b2a112e451393637e183615be135564df891468ca20'],
    guest: [49, 27974, '22ba44d89cd54792b9f529a43ed2c553765a46d26a55ad459223dc2713bd80b1', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 3802, 'f732b1502bcd95429233ffc80d9d760e595f4032526b42d9293aed8a574930a0'],
    tasks: [16, 13100, '10cc5b690965d7b8e411bebd24b0346b726193c37bed64cdb99936fe7d10003b', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019'],
    employee: [82, 80223, '22d0abfed7567bb688dbc458fe7c4e4c9bd5a9a289ca424fd708da2b91c2827a', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019'],
    apps: [107, 91423, '10f502307e29e9c9bc88c9c20d1245ebf453c851abb2cc73a000afdf158482f4', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 3514, '725a7dd9f7d4245400bd03f0f427cafa6b290ece41a38dfd3c987e550ee0bb52'],
    private: [34, 17958, '251ceff099c0cc21e58822dcd3995bf4a4968071f62a877c311ee62900d95ceb', 12, 'ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019', 6364, '48c6bae9ad35bfc3bc58ea20b82766cf086914131a71c34642540764e1acbc0a'],
    legacy: [147292, 'a3cedda53365acc666abdffd1675da4838476b4dbffed26f2633901bcedf9197'],
  });
});
