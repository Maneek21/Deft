// Prints the package of "Shipments", a small made-up App with one screen and
// one kind of private record. It runs inside the app image, where the App kit is:
//   docker run --rm -v "$PWD/look170:/look:ro" <image> node /look/app-package.mjs
const { buildDeftAppPackage, prepareDeftExperienceArtifact } = await import(process.env.APP_KIT ?? '/app/packages/app-kit/dist/index.js');

const list = [
  ['Larkspur Health', 'Two status screens for the front desk', 'Out for delivery'],
  ['Brindle & Co', 'Welcome pack for the beta team', 'Packed'],
  ['Quayside Freight', 'Replacement probe for the eu-west rack', 'Waiting for an address'],
  ['Fernhill Analytics', 'Printed launch brief, twelve copies, with the pricing sheet and the migration notes folded in', 'Delivered'],
];
const root = {
  kind: 'stack', id: 'page', title: 'Shipments', layout: 'vertical', children: [
    { kind: 'text', id: 'intro', tone: 'muted', text: 'Everything on its way to a Beacon customer this week.' },
    { kind: 'stack', id: 'bar', layout: 'toolbar', children: [
      { kind: 'input', id: 'find', label: 'Search shipments', value: '', placeholder: 'Search shipments', appearance: 'search' },
      { kind: 'button', id: 'add', label: 'New shipment', variant: 'primary' },
      { kind: 'button', id: 'export', label: 'Export', variant: 'secondary' },
    ] },
    { kind: 'stack', id: 'columns', layout: 'split', children: [
      { kind: 'stack', id: 'rows', title: 'This week', layout: 'list', surface: 'panel', children: list.map(([who, what, state], i) => ({
        kind: 'button', id: `row_${i}`, label: who, description: what, meta: state, variant: 'list', selected: i === 0 })) },
      { kind: 'stack', id: 'detail', title: 'Larkspur Health', layout: 'vertical', surface: 'panel', children: [
        { kind: 'text', id: 'what', tone: 'body', text: 'Two status screens for the front desk. The courier rings the side door; ask for the practice manager.' },
        { kind: 'grid', id: 'steps', columns: ['Step', 'When', 'Who'], rows: [['Packed', 'Fri 11 Dec', 'Jonah'], ['Collected', 'Mon 14 Dec', 'Courier'], ['Delivered', 'Tue 15 Dec', 'Courier']].map((cells, i) => ({ id: `step_${i}`, cells })) },
        { kind: 'button', id: 'done', label: 'Mark as delivered', variant: 'secondary' },
      ] },
    ] },
  ],
};
const worker = `self.onmessage = (event) => {
  const { kind, session_id, port } = event.data ?? {};
  if (kind !== 'start' || !port) return;
  port.postMessage({ version: 'deft.experience_bridge.v1', session_id, sequence: 1, kind: 'view', view: ${JSON.stringify({ root })} });
};`;
const screen = await prepareDeftExperienceArtifact('experiences/main.json', {
  schema_version: 'deft.experience_bundle.v1', worker_source: worker, entry_view: 'main', resource_keys: [], action_keys: [],
});
const text = (maxLength) => ({ type: 'string', maxLength });
const pkg = await buildDeftAppPackage({
  manifest: {
    schema_version: '5', id: 'community.quillmoss.shipments', version: '1.0.0', name: 'Shipments', license: 'AGPL-3.0-only',
    compatibility: { app_protocol: '5' }, modules: [], navigation: [],
    runtime_requirements: [{ key: 'provider', protocol_version: 'deft.app_runtime_channel.v2' }],
    private_capabilities: [], runtime_actions: [],
    sync_descriptors: [{
      schema_version: 'deft.app_sync_descriptor.v1', key: 'notes', runtime_requirement_key: 'provider', resource_type: 'delivery_note',
      requested_visibility: 'user_private', label_field: 'subject',
      record_schema: { type: 'object', properties: { subject: text(200), customer: text(120), note: text(2000) }, required: ['subject'], additionalProperties: false },
    }],
    experiences: [{ key: 'main', label: 'Shipments', artifact_path: screen.path, artifact_digest: screen.digest,
      bridge_version: 'deft.experience_bridge.v1', renderer_version: 'deft.trusted_renderer.v1' }],
    public_actions: [],
  },
  artifacts: [screen],
});
process.stdout.write(pkg.json);
