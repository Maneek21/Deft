/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * AI-assistants evidence, stage 0 ("catalog"): no model and no key.
 *
 * On the CI stack it (1) builds the made-up workspace over the HTTP API (lib.mts), (2) asks the MCP endpoint for the tool
 * list as four kinds of person token and saves each list, and (3) calls the Apps, Docs, Drives and Sheets tools once by
 * script, including the access edges.
 *
 * Run: pnpm --filter @deft/api exec tsx ../../scripts/ai-assistants-evidence/stage0.mts
 * Output: $AI_EVIDENCE_DIR/summary.json, tool-catalog/*.json, transcripts/stage0-calls.jsonl. No token is ever written.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { OUT, buildWorkspace, call, check, checks, expect, fact, facts, finish, key, listTools, officialClientCheck, refusal, rows, short, tool } from './lib.mts';

async function main() {
  const workspace = await buildWorkspace();
  if (!workspace) return;
  const { sessions, tokens, ids, apps } = workspace;
  const asMira = { bearer: sessions.mira };

  // -------------------------------------------------------------------------------------------------------------------- the tool lists
  const catalogs: Record<string, any[]> = {};
  const EXPECTED_APPS = ['module_list', 'module_schema_get', 'module_record_search', 'module_record_query', 'module_record_get', 'module_record_incoming', 'module_record_latest_related',
    'module_record_task_links', 'module_record_task_link', 'module_record_task_unlink', 'module_record_create', 'module_record_bulk_create', 'module_record_update', 'module_record_archive'];
  const EXPECTED_DOCS = ['document_search', 'document_get', 'document_create', 'document_edit', 'document_comment', 'drive_list'];
  const listed = await check('the MCP endpoint answers initialize and lists its tools for each kind of person token', async () => {
    const notes: string[] = [];
    for (const who of Object.keys(tokens)) {
      const served = await listTools(tokens[who]);
      catalogs[who] = served.tools;
      const serialized = JSON.stringify(catalogs[who]);
      writeFileSync(join(OUT, 'tool-catalog', `person-${who}.json`), JSON.stringify(catalogs[who], null, 1));
      notes.push(`${who}: ${catalogs[who].length} tools, ${serialized.length} characters (about ${Math.round(serialized.length / 4)} tokens)`);
      facts[`mcp_initialize_${who}`] = { protocol: served.hello.protocolVersion ?? null, server: served.hello.serverInfo ?? null, more_pages: served.morePages };
    }
    facts.tool_list_sizes = notes;
    return notes.join('; ');
  });
  if (!listed) return;
  const names = (who: string) => new Set((catalogs[who] ?? []).map((entry) => String(entry.name)));

  // The same endpoint through the official MCP client library, as a real assistant's connector reaches it.
  await fact('official_mcp_client', async () => officialClientCheck(tokens.owner, catalogs.owner.length));

  await check('the owner\'s tool list has all 14 Apps tools and the Docs and drives tools', async () => {
    const have = names('owner');
    const missing = [...EXPECTED_APPS, ...EXPECTED_DOCS].filter((name) => !have.has(name));
    expect(missing.length === 0, `missing: ${missing.join(', ')}`);
    return `${EXPECTED_APPS.length} Apps tools, ${EXPECTED_DOCS.length} Docs and drives tools`;
  });
  {
    const have = names('owner');
    const sheetWrite = (catalogs.owner ?? []).find((entry) => entry.name === 'sheet_write_cells');
    facts.person_tool_list = {
      document_send: have.has('document_send'),
      sheet_read_range: have.has('sheet_read_range'),
      sheet_write_cells: have.has('sheet_write_cells'),
      approval_tools: [...have].filter((name) => name.startsWith('approval_')),
      sheet_or_file_tools: [...have].filter((name) => /sheet|file|attachment|upload|csv/.test(name)),
      guest_apps_tools: [...names('guest')].filter((name) => name.startsWith('module_')).length,
      read_only_token_lists_write_tools: [...names('member-read-only')].filter((name) => /_create|_update|_archive|_edit|_comment/.test(name)).length,
      tool_names_over_64_characters: [...have].filter((name) => name.length > 64),
    };
    if (sheetWrite) {
      // Does the tool tell an assistant what one operation holds (for set_cells: cells, each with a cell and a raw value)?
      facts.sheet_write_cells_as_served = {
        description: sheetWrite.description,
        ops_schema: sheetWrite.inputSchema?.properties?.ops ?? null,
        names_the_fields_of_an_op: /\bcells\b/.test(JSON.stringify(sheetWrite.inputSchema?.properties?.ops ?? {})) || /\bcells\b/.test(String(sheetWrite.description)),
      };
    }
  }

  // ------------------------------------------------------------------------------------------------ Apps tools, once each, as the owner
  const owner = (name: string, args: Record<string, unknown>) => tool('owner', tokens.owner, name, args);
  let vendors: { moduleId: string; digest: string } | undefined;
  let acme: { id: string; resourceId: string } | undefined;
  let created: { id: string; revision: number } | undefined;
  const vendorRows = async () => {
    const answer = await owner('module_record_query', { module_id: vendors!.moduleId, collection_key: 'vendors', limit: 100 });
    expect(!answer.isError && Array.isArray(answer.json?.items), `module_record_query: ${short(answer.text, 300)}`);
    return answer.json.items as any[];
  };

  await check('module_list and module_schema_get: the vendor tracker and its schema', async () => {
    const all = await owner('module_list', {});
    expect(!all.isError && Array.isArray(all.json?.modules), `module_list: ${short(all.text, 300)}`);
    const found = all.json.modules.find((entry: any) => entry.slug === apps['vendor-tracker'].slug);
    expect(found, `the vendor tracker is not in module_list: ${short(all.json.modules.map((entry: any) => entry.slug), 200)}`);
    facts.module_list = all.json.modules.map((entry: any) => ({ name: entry.name, enabled: entry.enabled, collections: (entry.collections ?? []).map((collection: any) => collection.key) }));
    const schema = await owner('module_schema_get', { module_id: found.module_id });
    expect(!schema.isError, `module_schema_get: ${short(schema.text, 300)}`);
    vendors = { moduleId: found.module_id, digest: found.manifest_digest };
    return `${all.json.modules.length} apps listed; the schema answer is ${schema.text.length} characters`;
  });
  if (!vendors) return;

  await check('module_record_search, module_record_query and module_record_get: read the sample vendors', async () => {
    const searched = await owner('module_record_search', { query: 'Acme' });
    expect(!searched.isError, `module_record_search: ${short(searched.text, 300)}`);
    facts.search_finds_acme = Array.isArray(searched.json?.items) ? searched.json.items.map((item: any) => item.title) : short(searched.text, 200);
    const all = await vendorRows();
    const row = all.find((record) => record?.data?.name === 'Acme Hosting');
    expect(row && typeof row.id === 'string', `Acme Hosting is not among ${all.length} vendors`);
    const got = await owner('module_record_get', { record_id: row.id });
    expect(!got.isError && got.json?.record?.data?.name === 'Acme Hosting', `module_record_get: ${short(got.text, 300)}`);
    acme = { id: row.id, resourceId: got.json.record.resource_id };
    return `${all.length} vendors; Acme Hosting read back`;
  });

  await check('module_record_create as a person: the record is there at once, with no approval', async () => {
    const before = (await vendorRows()).length;
    const made = await owner('module_record_create', { module_id: vendors!.moduleId, collection_key: 'vendors', data: { name: 'Stage Zero Supplies', status: 'evaluating', category: 'software', annual_cost: 1200 },
      relations: {}, expected_manifest_digest: vendors!.digest, idempotency_key: key() });
    const after = (await vendorRows()).length;
    facts.person_single_create = { asked_for_approval: /pending_approval|requires human approval/i.test(made.text), vendors_before: before, vendors_after: after, answer: short(made.text, 300) };
    expect(!made.isError && typeof made.json?.record_id === 'string', `module_record_create: ${short(made.text, 400)}`);
    expect(after === before + 1, `vendors ${before} -> ${after}`);
    created = { id: made.json.record_id, revision: made.json.revision };
    return `vendors ${before} -> ${after}; no approval was asked`;
  });

  await check('module_record_update as a person: the new vendor moves to active at once', async () => {
    expect(created, 'no record was made');
    const updated = await owner('module_record_update', { record_id: created!.id, patch: { status: 'active' }, expected_revision: created!.revision, expected_manifest_digest: vendors!.digest, idempotency_key: key() });
    expect(!updated.isError, `module_record_update: ${short(updated.text, 400)}`);
    const got = await owner('module_record_get', { record_id: created!.id });
    facts.person_single_update = { asked_for_approval: /pending_approval|requires human approval/i.test(updated.text), status_now: got.json?.record?.data?.status ?? null };
    expect(got.json?.record?.data?.status === 'active', `the status is ${String(got.json?.record?.data?.status)}`);
    created!.revision = got.json.record.revision;
    return 'status evaluating -> active, read back';
  });

  let pendingAction: string | undefined;
  await check('module_record_bulk_create as a person: waits for approval and creates nothing', async () => {
    const before = (await vendorRows()).length;
    const proposed = await owner('module_record_bulk_create', { module_id: vendors!.moduleId, collection_key: 'vendors', expected_manifest_digest: vendors!.digest, idempotency_key: key(),
      rows: ['Harbour Print', 'Juniper Legal', 'Kestrel Catering'].map((name) => ({ data: { name, status: 'evaluating', category: 'services' } })) });
    const after = (await vendorRows()).length;
    facts.person_bulk_create = { status: proposed.json?.status ?? null, approval_tier: proposed.json?.approval_tier ?? null, vendors_before: before, vendors_after: after, answer: short(proposed.text, 300) };
    expect(!proposed.isError, `module_record_bulk_create: ${short(proposed.text, 400)}`);
    expect(proposed.json?.status === 'pending_approval' && after === before, `status ${String(proposed.json?.status)}; vendors ${before} -> ${after}`);
    pendingAction = proposed.json.action_id;
    return `status pending_approval; vendors stayed at ${after}`;
  });

  await fact('approval_list_and_get', async () => {
    const all = await owner('approval_list', {});
    const one = pendingAction ? await owner('approval_get', { action_id: pendingAction }) : null;
    return { approval_list: `${all.isError ? 'ERROR ' : ''}${short(all.text, 300)}`, approval_get: one ? `${one.isError ? 'ERROR ' : ''}${short(one.text, 300)}` : 'no pending action' };
  });

  await check('a rejected approval changes nothing', async () => {
    expect(pendingAction, 'no pending action to reject');
    const before = (await vendorRows()).length;
    const rejected = await owner('approval_reject', { action_id: pendingAction, reason: 'Stage 0: rejected on purpose.' });
    let how = `approval_reject with the proposing token: ${rejected.isError ? 'refused' : 'accepted'} (${short(rejected.text, 200)})`;
    facts.same_token_can_reject_its_own_proposal = !rejected.isError;
    if (rejected.isError) {
      const byHand = await call('POST', `/api/agent/actions/${pendingAction}/reject`, { ...asMira, body: { reason: 'Stage 0: rejected on purpose.' } });
      how += `; the owner's sign-in then answered ${refusal(byHand)}`;
    }
    const after = (await vendorRows()).length;
    expect(after === before, `vendors ${before} -> ${after} after the rejection; ${how}`);
    return `${how}; vendors stayed at ${after}`;
  });

  await fact('same_token_approving_its_own_bulk_create', async () => {
    const before = (await vendorRows()).length;
    const proposed = await owner('module_record_bulk_create', { module_id: vendors!.moduleId, collection_key: 'vendors', expected_manifest_digest: vendors!.digest, idempotency_key: key(),
      rows: ['Lantern Couriers', 'Marlow Signs'].map((name) => ({ data: { name, status: 'evaluating', category: 'services' } })) });
    if (typeof proposed.json?.action_id !== 'string') return { proposal: short(proposed.text, 300) };
    const approved = await owner('approval_approve', { action_id: proposed.json.action_id });
    const after = (await vendorRows()).length;
    return { approve_answer: `${approved.isError ? 'ERROR ' : ''}${short(approved.text, 300)}`, vendors_before: before, vendors_after: after,
      reading: after > before ? 'the token that proposed the bulk create approved it itself, and the records were created' : 'the same token could not make the records appear' };
  });

  await check('task links: module_record_task_link, module_record_task_links and module_record_task_unlink', async () => {
    expect(acme, 'Acme Hosting was not read');
    const task = await owner('task_create', { title: 'Call Acme Hosting about the renewal', idempotency_key: key() });
    const identifier = [task.json?.task_key, task.json?.id].find((value) => typeof value === 'string' && value.length > 0);
    expect(!task.isError && identifier, `task_create: ${short(task.text, 300)}`);
    const linked = await owner('module_record_task_link', { resource_id: acme!.resourceId, task_identifier: identifier, idempotency_key: key() });
    expect(!linked.isError && linked.json?.created === true, `module_record_task_link: ${short(linked.text, 300)}`);
    const links = await owner('module_record_task_links', { resource_id: acme!.resourceId });
    expect(!links.isError && links.json?.count === 1, `module_record_task_links: ${short(links.text, 300)}`);
    const unlinked = await owner('module_record_task_unlink', { resource_id: acme!.resourceId, task_identifier: identifier, idempotency_key: key() });
    expect(!unlinked.isError && unlinked.json?.removed === true, `module_record_task_unlink: ${short(unlinked.text, 300)}`);
    return `task ${String(identifier)} linked, listed (1) and unlinked, with no approval`;
  });

  await check('module_record_incoming and module_record_latest_related: what points at Acme Hosting', async () => {
    expect(acme, 'Acme Hosting was not read');
    const incoming = await owner('module_record_incoming', { record_id: acme!.id, collection_key: 'contracts', field_key: 'vendor_id', limit: 10 });
    expect(!incoming.isError && Array.isArray(incoming.json?.items), `module_record_incoming: ${short(incoming.text, 300)}`);
    expect(incoming.json.items.some((record: any) => record?.data?.title === 'Acme Hosting annual plan'), `the contract is not among ${incoming.json.items.length} incoming records`);
    const latest = await owner('module_record_latest_related', { record_id: acme!.id });
    expect(!latest.isError, `module_record_latest_related: ${short(latest.text, 300)}`);
    return `the contract "Acme Hosting annual plan" points at it; latest related: ${short(latest.json, 160)}`;
  });

  await check('module_record_archive as a person: the new vendor is archived', async () => {
    expect(created, 'no record was made');
    const before = (await vendorRows()).length;
    const archived = await owner('module_record_archive', { record_id: created!.id, expected_revision: created!.revision, expected_manifest_digest: vendors!.digest, idempotency_key: key() });
    const after = (await vendorRows()).length;
    facts.person_archive = { asked_for_approval: /pending_approval|requires human approval/i.test(archived.text), vendors_before: before, vendors_after: after, answer: short(archived.text, 300) };
    expect(!archived.isError, `module_record_archive: ${short(archived.text, 400)}`);
    return `vendors listed ${before} -> ${after}; ${archived.json?.archived === true ? 'archived at once, with no approval' : short(archived.text, 160)}`;
  });

  // ---------------------------------------------------------------------------------------------------------- Docs, drives and Sheets
  await check('drive_list and document_search: the owner sees the drives and finds the launch plan', async () => {
    const drives = await owner('drive_list', {});
    expect(!drives.isError && /Team/.test(drives.text) && /Finance/.test(drives.text), `drive_list: ${short(drives.text, 300)}`);
    facts.drive_list_answer = short(drives.text, 900);
    const inside = await owner('drive_list', { drive_id: ids.drive_team });
    facts.drive_list_inside_team = `${inside.isError ? 'ERROR ' : ''}${short(inside.text, 900)}`;
    const found = await owner('document_search', { query: 'Launch plan' });
    expect(!found.isError && /Launch plan/.test(found.text), `document_search: ${short(found.text, 300)}`);
    return 'three drives listed; "Launch plan" found';
  });

  await check('document_get: the launch plan comes back as Markdown with block ids', async () => {
    const got = await owner('document_get', { document_id: ids.doc_launch });
    expect(!got.isError && /Timline/.test(got.text) && /block:/.test(got.text), `document_get: ${short(got.text, 400)}`);
    return `${got.text.length} characters, with block markers`;
  });

  await check('document_create as a person: a new document in Team, at once', async () => {
    const made = await owner('document_create', { title: 'Stage 0 meeting notes', markdown: '# Stage 0 meeting notes\n\nWritten by the catalog check.', drive_id: ids.drive_team, idempotency_key: key() });
    expect(!made.isError && made.json?.created === true && typeof made.json?.document_id === 'string', `document_create: ${short(made.text, 400)}`);
    const got = await owner('document_get', { document_id: made.json.document_id });
    expect(!got.isError && /catalog check/.test(got.text), `the new document does not read back: ${short(got.text, 300)}`);
    return 'made and read back, with no approval';
  });

  await check('document_comment as a person: a comment on the launch plan', async () => {
    const made = await owner('document_comment', { document_id: ids.doc_launch, body_markdown: 'Stage 0: a comment from the catalog check.', idempotency_key: key() });
    facts.person_document_comment = short(made.text, 300);
    expect(!made.isError && made.json?.commented === true, `document_comment: ${short(made.text, 400)}`);
    return 'posted at once';
  });

  await check('document_edit as a person: a paragraph appended to the launch plan', async () => {
    const edited = await owner('document_edit', { document_id: ids.doc_launch, ops: [{ op: 'append', markdown: 'Stage 0: appended by the catalog check.' }], summary: 'Stage 0 append', idempotency_key: key() });
    const got = await owner('document_get', { document_id: ids.doc_launch });
    facts.person_document_edit = { landing: edited.json?.landing ?? null, answer: short(edited.text, 400), text_is_in_the_document: /appended by the catalog check/.test(got.text) };
    expect(!edited.isError, `document_edit: ${short(edited.text, 400)}`);
    return `landing ${String(edited.json?.landing)}; the text is ${/appended by the catalog check/.test(got.text) ? '' : 'not '}in the document`;
  });

  if (names('owner').has('sheet_read_range')) {
    await check('sheet_read_range: the Budget spreadsheet is read', async () => {
      expect(ids.sheet_budget, 'no spreadsheet was made');
      const read = await owner('sheet_read_range', { document_id: ids.sheet_budget, range: 'A1:C5' });
      expect(!read.isError, `sheet_read_range: ${short(read.text, 400)}`);
      return short(read.text, 300);
    });
    await fact('person_sheet_write', async () => {
      const wrote = await owner('sheet_write_cells', { document_id: ids.sheet_budget, summary: 'Stage 0: two cells',
        ops: [{ op: 'set_cells', cells: [{ cell: 'A1', raw: 'Films' }, { cell: 'B1', raw: '18450' }] }], idempotency_key: key() });
      const read = await owner('sheet_read_range', { document_id: ids.sheet_budget, range: 'A1:B2' });
      return { error: wrote.isError, landing: wrote.json?.landing ?? null, waits_for_approval: /pending|suggest/i.test(wrote.text), answer: short(wrote.text, 400), read_back: short(read.text, 400) };
    });
  } else {
    facts.person_sheet_write = 'this head lists no sheet tools for a person';
  }

  // ----------------------------------------------------------------------------------------------------------------------- access edges
  await check('a guest reaches no app', async () => {
    if (!tokens.guest) return `the product issued no token to the guest (${String((facts.personal_tokens as string[]).find((note) => note.startsWith('guest')))})`;
    const answer = await tool('guest', tokens.guest, 'module_list', {});
    const seen = Array.isArray(answer.json?.modules) ? answer.json.modules.length : 0;
    facts.guest_module_list = { error: answer.isError, apps_listed: seen, answer: short(answer.text, 300) };
    expect(answer.isError || seen === 0, `the guest saw ${seen} apps`);
    return answer.isError ? `refused: ${short(answer.text, 160)}` : 'an empty list';
  });

  await check('a read-only token cannot write: module_record_create is refused and nothing is made', async () => {
    const before = (await vendorRows()).length;
    const answer = await tool('member-read-only', tokens['member-read-only'], 'module_record_create', { module_id: vendors!.moduleId, collection_key: 'vendors', data: { name: 'Should Not Exist', status: 'evaluating', category: 'software' },
      relations: {}, expected_manifest_digest: vendors!.digest, idempotency_key: key() });
    const after = (await vendorRows()).length;
    facts.read_only_write = { error: answer.isError, answer: short(answer.text, 300) };
    expect(answer.isError && after === before, `error ${String(answer.isError)}; vendors ${before} -> ${after}; ${short(answer.text, 200)}`);
    return short(answer.text, 200);
  });

  await check('a document in a drive the person is not in cannot be read or found (Tomas, Salary bands)', async () => {
    const answer = await tool('member', tokens.member, 'document_get', { document_id: ids.doc_salary });
    facts.document_not_visible = { error: answer.isError, answer: short(answer.text, 300) };
    expect(answer.isError && !/61,275/.test(answer.text), `the member read it: ${short(answer.text, 200)}`);
    const searched = await tool('member', tokens.member, 'document_search', { query: 'Salary bands' });
    expect(!/61,275/.test(searched.text) && !searched.text.includes(ids.doc_salary), `the member's search shows it: ${short(searched.text, 200)}`);
    const open = await tool('member', tokens.member, 'document_get', { document_id: ids.doc_launch });
    facts.member_reads_open_drive_document = !open.isError;
    return short(answer.text, 200);
  });

  await check('a made-up record id is refused plainly', async () => {
    const answer = await owner('module_record_get', { record_id: randomUUID() });
    facts.made_up_record = { error: answer.isError, answer: short(answer.text, 300) };
    expect(answer.isError, `it answered: ${short(answer.text, 200)}`);
    return short(answer.text, 200);
  });

  // An app the owner switched off (Light CRM, in setup): what a person's own token is told.
  await fact('switched_off_app_over_mcp', async () => {
    const app = apps['light-crm'];
    if (!app || !ids.disabled_app) return 'the app could not be installed and switched off in setup';
    const listed = await owner('module_list', {});
    const entry = (listed.json?.modules ?? []).find((module: any) => module.slug === app.slug);
    const read = await owner('module_record_query', { module_id: app.moduleId, collection_key: 'companies', limit: 5 });
    return { in_module_list: entry ? { enabled: entry.enabled } : 'not listed', module_record_query: `${read.isError ? 'ERROR ' : ''}${short(read.text, 300)}` };
  });

  // A person's own bulk create in an app that is closed to agents, as every newly installed app is (Supplier shortlist,
  // in setup): proposed with their token, then approved by the same person in Deft with their sign-in.
  await fact('person_bulk_create_in_an_app_closed_to_agents', async () => {
    const app = apps['supplier-shortlist'];
    if (!app) return 'the app could not be installed in setup';
    const count = async () => (await rows(workspace, 'supplier-shortlist', 'vendors')).length;
    const before = await count();
    const proposed = await owner('module_record_bulk_create', { module_id: app.moduleId, collection_key: 'vendors', expected_manifest_digest: app.digest, idempotency_key: key(),
      rows: ['Nettle Logistics', 'Osprey Hire'].map((name) => ({ data: { name, status: 'evaluating', category: 'services' } })) });
    if (typeof proposed.json?.action_id !== 'string') return { proposal: `${proposed.isError ? 'ERROR ' : ''}${short(proposed.text, 300)}` };
    const approved = await call('POST', `/api/agent/actions/${proposed.json.action_id}/approve`, asMira);
    const after = await count();
    return { approved_by_the_owner_in_deft: `${approved.status} ${short(approved.body, 400)}`, suppliers_before: before, suppliers_after: after,
      reading: after === before + 2 ? 'the two records were created' : 'the owner approved their own bulk create and the records were not created' };
  });
}

await main().catch((error) => {
  checks.push({ name: 'the stage 0 script ran to its end', pass: false, detail: short(error instanceof Error ? error.stack ?? error.message : error, 900) });
});
finish('catalog', {}, ['No model was called in this stage.']);
