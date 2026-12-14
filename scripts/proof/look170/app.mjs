// Installs the small made-up App from app-package.mjs the way an owner does: stage, review, turn on. Then Nadia
// allows its private records and, as its operator, hands in four of them. Nothing outside this machine is asked.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { eventually } from '../lib/api.mjs';

export async function installApp({ nadia, sql, step }) {
  const vars = {};
  const here = fileURLToPath(new URL('.', import.meta.url));
  await step('app: install', async () => {
    const pkg = execFileSync('docker', ['run', '--rm', '-v', `${here}:/look:ro`, '--entrypoint', 'node', `look170:${process.env.BEFORE}`, '/look/app-package.mjs'], { encoding: 'utf8', maxBuffer: 8e6 });
    const { app } = await nadia.post('/api/apps/stage', JSON.parse(pkg));
    const at = `/api/app-runtime-review/${app.id}`;
    const { review_request } = await nadia.get(`${at}/context?app_version_id=${app.version_id}`);
    const { review_digest } = await nadia.post(`${at}/review`, review_request);
    await nadia.post(`${at}/activate`, { ...review_request, expected_review_digest: review_digest, accept_host_policy: true });
    Object.assign(vars, { app: app.id, installation: app.id, experience: 'main' });
  });
  if (!vars.app) return vars;
  await step('app: private records', async () => {
    const root = '/api/app-resource-sync-management';
    const { setup } = await nadia.get(`${root}/setup?installation_id=${vars.app}`);
    const consent = setup.descriptors[0].consent_request;
    const { review } = await nadia.post(`${root}/reviews/prepare`, consent);
    const { binding } = await nadia.post(`${root}/bindings/activate`, { ...consent, expected_review_digest: review.review_digest, accept_host_policy: true });
    Object.assign(vars, { binding: binding.binding_id, registration: binding.registration_id, type: 'delivery_note' });
    const { session } = await nadia.req('POST', `${root}/bindings/${binding.binding_id}/sessions`);
    const who = { schema_version: 'deft.app_runtime_channel.v2', audience: 'app_resource_sync', session_id: session.session_id };
    const channel = async (name, body) => {
      const r = await fetch(`${nadia.base}/api/app-resource-sync/channel/${name}`, { method: 'POST', headers: { authorization: `AppRuntime ${session.session_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...body, ...who }) });
      const json = await r.json();
      if (!r.ok) throw new Error(`${name} said ${r.status} ${json.code}`);
      return json;
    };
    // The app looks for records to fetch once a minute; this asks it to look now.
    sql("UPDATE job_queue SET run_at = now() WHERE name = 'app-resource-sync-scan' AND status = 'pending';");
    const { claim } = await eventually(async () => { const r = await channel('claim', { max_claims: 1 }); return r.claim ? r : null; }, { tries: 40, waitMs: 3000 });
    const mine = { run_id: claim.run_id, attempt_id: claim.attempt_id, claim_token: claim.claim_token, sequence: claim.sequence };
    const { started } = await channel('start', mine);
    const notes = [
      ['Side door, ask for the practice manager', 'Larkspur Health', 'The front desk is busy until ten. Ring the side door and ask for the practice manager. She signs for both screens.'],
      ['Leave with reception', 'Brindle & Co', 'Nobody is in the office on Mondays. Reception on the ground floor takes parcels until six.'],
      ['The loading bay closes at four, and the driver needs a name from us before the gate opens', 'Quayside Freight', 'Send the name of the driver the day before. Without it the gate stays shut and the parcel goes back to the depot.'],
      ['Delivered and signed', 'Fernhill Analytics', 'Signed at 14:20.'],
    ];
    await channel('result', { ...mine, sequence: started.sequence, status: 'returned', provider_succeeded: true, page: { schema_version: 'deft.app_sync_page.v1', tombstones: [], next_cursor: null, has_more: false,
      upserts: notes.map(([subject, customer, note], i) => ({ id: `note-${i + 1}`, revision: '1', data: { subject, customer, note } })) } });
    const page = await eventually(async () => { const r = await nadia.get(`/api/app-resource-private/bindings/${vars.binding}/records`); return (r.records ?? r.items)?.length ? r : null; }, { tries: 20, waitMs: 2000 });
    const rows = page.records ?? page.items;
    vars.projection = (rows.find((r) => JSON.stringify(r).includes('Side door')) ?? rows[0]).projection_id;
  });
  return vars;
}
