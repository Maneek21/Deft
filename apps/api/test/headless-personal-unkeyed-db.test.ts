// Disposable CI only. Each keyless dispatch uses a newly resolved request principal.
// At 5c375e8f2 knowledge.ts:530–551 has no keyless token revocation/expiry read,
// and human/idempotency.ts:132–134 executes immediately without a key.
import { createServer } from 'node:http';
import { runtimeSecurityPackage } from './fixtures/runtime-security-package.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { securityTestDatabaseIsSafe } from './fixtures/security-test-database.js';
test('all 18 personal unkeyed operations refuse a key without changes then execute without it', { timeout: 120000 }, async t => {
  assert.ok(securityTestDatabaseIsSafe(), 'Disposable test database required');
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  Object.assign(process.env, { DEFT_APPS_ENABLED: 'true', DEFT_APP_PRIVATE_STATE_ENABLED: 'true', DEFT_APP_RUNS_ENABLED: 'true', DEFT_APP_RUN_APP_ORIGIN_ENABLED: 'true',
    DEFT_APP_ATTACHMENT_BROKER_ENABLED: 'true', DEFT_APP_RUNTIME_CHANNEL_ENABLED: 'true', DEFT_APP_V5_RUNTIME_ACTIONS_ENABLED: 'true',
    DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED: 'true', DEFT_APP_EXPERIENCE_RESOURCE_EXPOSURE_ENABLED: 'true' });
  const ring = (id: string) => ({ current: id, keys: { [id]: createHash('sha256').update(`private-state-test:${id}`).digest('base64') } });
  process.env.DEFT_APP_RUN_KEYRINGS = JSON.stringify({ schema_version: 'deft.app_run_keyring.v1', run_encryption: ring('private-enc'), receipt_signing: ring('private-sign'), fingerprint: ring('private-fp') });
  const [{ app }, { db, closeDb }, s, web, runtime] = await Promise.all([import('../src/index.js'), import('../src/lib/db.js'),
    import('@deft/db/schema'), import('../src/lib/web-sessions.js'), import('../src/lib/app-run-runtime.js')]);
  t.after(async () => { await runtime.shutdownAppRunRuntime(); await closeDb(); });
  const { setupSocket } = await import('../src/socket.js');
  const sockets = setupSocket(createServer());
  t.after(async () => { await sockets.close(); });
  // Separate tenants keep both full runs under the normal per-actor admission limit.
  for (const demoted of [false, true]) {
    const org = randomUUID(), owner = randomUUID(), member = randomUUID(), suffix = randomUUID();
    await db.insert(s.orgs).values({ id: org, name: 'Restored Run fixture', slug: `restored-run-${suffix}` });
    await db.insert(s.users).values([{ id: owner, name: 'Owner', email: `run-owner-${suffix}@example.test` }, { id: member, name: 'Member', email: `run-member-${suffix}@example.test` }]);
    await db.insert(s.orgMembers).values([{ id: randomUUID(), org_id: org, user_id: owner, role: 'owner', is_active: true }, { id: randomUUID(), org_id: org, user_id: member, role: 'member', is_active: true }]);
    const first = await web.createWebSession({ id: owner, org_id: org, email: `run-owner-${suffix}@example.test` });
    const request = (path: string, method = 'GET', body?: unknown, token = first.accessToken) => app.request('http://localhost' + path, {
      method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const call = async (path: string, method = 'GET', body?: unknown, token = first.accessToken) => {
      const response = await request(path, method, body, token); const result = await response.json() as any;
      assert.ok(response.ok, `${path}: HTTP ${response.status} ${JSON.stringify(result)}`); return result;
    };
    const packed = (await runtimeSecurityPackage()).json;
    const parsed = JSON.parse(packed);
    const { app: installed } = await call('/api/apps/blob/composition/stage', 'POST', packed);
    const context = await call(`/api/apps/blob/composition/${installed.id}/context?app_version_id=${installed.version_id}`);
    const { review } = await call(`/api/apps/blob/composition/${installed.id}/review`, 'POST', context.review_request);
    await call(`/api/apps/blob/composition/${installed.id}/activate`, 'POST', { ...context.review_request, expected_review_digest: review.review_digest, accept_host_policy: true });
    const setup = await call(`/api/apps/blob/composition/${installed.id}/runtime/context?app_version_id=${installed.version_id}`);
    const bindingRequest = setup.actions.find((action: any) => action.key === 'send_message').review_request;
    const { review: bindingReview } = await call('/api/apps/blob/composition/runtime/reviews/prepare', 'POST', bindingRequest);
    const { binding } = await call('/api/apps/blob/composition/runtime/bindings/activate', 'POST', { ...bindingRequest, expected_review_digest: bindingReview.review_digest, accept_host_policy: true });
    const experienceKey = parsed.manifest.experiences[0].key;
    const create = (token = first.accessToken) => call(`/api/app-experiences/${installed.id}/${experienceKey}/sessions`, 'POST', {}, token);
    const { setup: syncSetup } = await call('/api/apps/blob/sync/setup?installation_id='+installed.id+'&operator_user_id='+owner);
    const syncBindings: string[] = [];
    for (const descriptor of syncSetup.descriptors) {
      const consent=descriptor.consent_request;
      const {review:r}=await call('/api/apps/blob/sync/reviews/prepare','POST',consent);
      const activated = await call('/api/apps/blob/sync/bindings/activate','POST',{...consent,expected_review_digest:r.review_digest,accept_host_policy:true}); syncBindings.push(activated.binding.binding_id);
    }
    const current=await create(), sid=current.pin.session_id, base='/api/app-experiences/sessions/'+sid;
    const {review_token,review_digest}=await call(base+'/access/review','POST',{});
    await call(base+'/access/accept','POST',{review_token,review_digest,accept_exposure:true});
    const policyPath=base+'/agent-policies/send_message';
    assert.deepEqual(await call(policyPath),{mode:'deny',revision:0});
    assert.deepEqual(await call(policyPath,'PUT',{mode:'require_approval',expected_revision:0}),{mode:'require_approval',revision:1});
    const input={to:'recipient@example.test',subject:'Batch exact input',body:'PRIVATE-BATCH-ACTION',message_id:'<batch-probe@example.test>'};
    const proposal={runtime_binding_id:binding.binding_id,idempotency_key:randomUUID(),title:'Two reviewed emails',items:[{key:'first',label:'First recipient',input},{key:'second',label:'Second recipient',input:{...input,to:'second@example.test',message_id:'<batch-second@example.test>'}}]};
    const { HUMAN_TOOLS } = await import('../src/lib/mcp-tools/human.js');
    const { issuePersonalMcpToken, resolveMcpPrincipal } = await import('../src/lib/mcp-token.js');
    const scopes = ['read:apps','read:app-runs','invoke:apps','read:workspace','write:workspace','read:calendar',
      'write:calendar','write:wiki','read:wiki','read:messages','write:messages','write:tasks','read:tasks'];
    const issued = await issuePersonalMcpToken({ orgId: org, userId: owner, createdBy: owner, scopes, name: 'unkeyed' });
    async function currentActor() {
      const principal = await resolveMcpPrincipal(issued.raw);
      assert.ok(principal.kind === 'human');
      return { ...principal, principal_kind: 'human' as const };
    }
    const q = (sql: string, args: unknown[]) => db.$client.query(sql, args);
    const state = async () => {
      const rows = [];
      for (const table of ['agent_employees','events','wiki_pages','projects','tasks','attention_items','attention_events',
        'notifications','agent_actions','native_reference_states','app_action_batches','app_runs','native_create_requests','job_queue']) {
        rows.push((await q('SELECT to_jsonb(r) AS row FROM ' + table + ' r WHERE org_id=$1 ORDER BY to_jsonb(r)', [org])).rows);
      }
      rows.push((await q("SELECT * FROM oauth_audit_events WHERE org_id=$1 AND event='mcp_idempotency_result' ORDER BY id", [org])).rows);
      return rows;
    };
    const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');
    for (const transport of ['direct', 'rpc', 'legacy']) {
      const seen = new Set<string>();
      const previous = await currentActor();
      assert.equal(previous.role, 'owner');
      async function exercise(name: string, args: Record<string, unknown>) {
        const invoke = async (input: Record<string, unknown>) => {
          if (transport === 'direct') return HUMAN_TOOLS[name]!(input, await currentActor());
          const params = { name, arguments: input };
          const rpc = transport === 'rpc';
          const response = await mcpServerV1Routes.request(rpc ? '/' : '/tools/call', {
            method: 'POST', headers: { authorization: 'Bearer ' + issued.raw, 'content-type': 'application/json' },
            body: JSON.stringify(rpc ? { jsonrpc: '2.0', id: 1, method: 'tools/call', params } : params),
          });
          assert.equal(response.status, 200, transport + ' ' + name);
          const body = JSON.parse(await response.text());
          return rpc ? body.result : body;
        };
        const before = await state();
        const keyed = { ...args, idempotency_key: randomUUID() };
        if (demoted) {
          assert.equal((await currentActor()).role, 'member');
          const stale = await HUMAN_TOOLS[name]!(keyed, previous);
          assert.deepEqual(stale, { isError: true, content: [{ type: 'text',
            text: 'FORBIDDEN: This connection cannot perform the requested action.' }] }, name);
          assert.deepEqual(await state(), before, name);
          if (name === 'agent_employee_update_state') {
            const plain = await invoke(args);
            assert.deepEqual(await invoke(keyed), plain);
            assert.deepEqual(plain, { isError: true, content: [{ type: 'text', text: transport === 'direct'
              ? 'Only workspace owners and admins can pause, resume, or mark an agent healthy'
              : 'This role cannot use the requested tool.' }] });
            assert.deepEqual(await state(), before);
            seen.add(name);
            return;
          }
        }
        const denied = await invoke(keyed);
        assert.deepEqual(denied, { isError: true, structuredContent: { code: 'VALIDATION_ERROR' },
          content: [{ type: 'text', text: 'VALIDATION_ERROR: idempotency_key is not accepted for this tool.' }] }, name);
        assert.deepEqual(await state(), before, name);
        const answer = await invoke(args);
        assert.equal(answer.isError, false, name + ' ' + answer.content[0]!.text);
        seen.add(name);
        return JSON.parse(answer.content[0]!.text);
      }

      // Cancel an owned pending batch. No approval, operator or external provider.
      const proposed = await HUMAN_TOOLS.app_action_batch_propose!({ ...proposal, idempotency_key: randomUUID() }, await currentActor());
      assert.equal(proposed.isError, false);
      const batch = JSON.parse(proposed.content[0]!.text).batch;
      assert.equal(batch.state, 'pending_approval');
      if (demoted) {
        await q("UPDATE org_members SET role='owner' WHERE org_id=$1 AND user_id=$2", [org, member]);
        assert.equal((await q("UPDATE org_members SET role='member' WHERE org_id=$1 AND user_id=$2 AND role='owner'", [org, owner])).rowCount, 1);
      }
      assert.equal((await exercise('app_action_batch_cancel', { batch_id: batch.id })).batch.state, 'cancelled');

      const employee = randomUUID(), actor = randomUUID();
      await q("INSERT INTO users (id,name,kind,is_agent,agent_employee_id) VALUES ($1,'Agent','agent',true,$2)", [actor,employee]);
      await q("INSERT INTO org_members (id,org_id,user_id,role,is_active) VALUES ($1,$2,$3,'member',true)", [randomUUID(),org,actor]);
      await q(`INSERT INTO agent_employees (id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
        VALUES ($1,$2,$3,'Agent',$4,'custom','Test','conservative',true,true,'custom_mcp',$5)`, [employee,org,actor,'agent-'+employee,owner]);
      await exercise('agent_employee_update_state', { employee_id: employee, state: 'healthy' });
      const meeting = await exercise('calendar_event_create', { title: 'Meeting', start: '2030-01-01T10:00:00Z', end: '2030-01-01T11:00:00Z' });
      await exercise('calendar_event_update', { event_id: meeting.event.id, location: 'New room' });
      await exercise('calendar_event_cancel', { event_id: meeting.event.id });
      await exercise('wiki_upsert', { title: 'Wiki ' + transport, content: 'Current text' });
      await exercise('memory_write', { title: 'Memory ' + transport, body: 'Fresh text' });
      const { project: { id: projectId } } = await exercise('project_create', { name: 'Example', prefix: 'EX' + transport.slice(0, 3).toUpperCase(),
        ...(demoted ? { lead_id: owner } : {}) });
      await exercise('project_update', { project_id: projectId, name: 'Renamed' });
      const notice = randomUUID();
      await db.insert(s.notifications).values([notice, randomUUID()].map(id => ({ id, org_id: org, user_id: owner, title: 'Unread', type: 'system' as const })));
      await exercise('inbox_mark_read', { notification_id: notice });
      await exercise('inbox_mark_all_read', {});
      const pending = async () => {
        const id = randomUUID();
        await q(`INSERT INTO agent_actions (id,org_id,user_id,source,action,params,approval_tier,approval_status)
          VALUES ($1,$2,$3,'mention','create_task',$4::jsonb,'quick','pending')`,
        [id,org,owner,JSON.stringify({ title: 'Approved task', resolved_project_id: projectId })]);
        return id;
      };
      for (const name of ['attention_acknowledge','attention_snooze','attention_resolve']) {
        const item = randomUUID();
        await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title)
          VALUES($1,$2,$3,'approval','approvals',$4,'agent_action',$5,'Approve task')`, [item,org,owner,item,await pending()]);
        await exercise(name, { attention_id: item, ...(name === 'attention_snooze' ? { until: '2099-01-01T00:00:00Z' } : {}) });
      }
      await exercise('approval_reject', { action_id: await pending(), reason: 'No' });
      await exercise('approval_approve', { action_id: await pending() });
      await exercise('project_archive', { project_id: projectId });
      const room = randomUUID(), message = randomUUID();
      await db.insert(s.spaces).values({ id: room, org_id: org, name: 'Source', type: 'public' });
      await db.insert(s.spaceMembers).values({ space_id: room, user_id: owner });
      await db.insert(s.messages).values({ id: message, org_id: org, space_id: room, user_id: owner, content: 'Source' });
      await exercise('native_mentions_publish', { source: { kind: 'message', id: message },
        content_hash: createHash('sha256').update('Source').digest('hex') });
      assert.equal(seen.size, 18);
      if (demoted) {
        assert.equal((await q("UPDATE org_members SET role='owner' WHERE org_id=$1 AND user_id=$2 AND role='member'", [org, owner])).rowCount, 1);
        await q("UPDATE org_members SET role='member' WHERE org_id=$1 AND user_id=$2", [org, member]);
      }
    }
  }
});
