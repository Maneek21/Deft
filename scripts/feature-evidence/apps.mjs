// What the stories about apps share: adding an app and its records through the API as a person, and days counted from today.

const two = (n) => String(n).padStart(2, '0');
/** A day this many days from today, as YYYY-MM-DD, in the timezone of the run (zone.sh), which the browser has too. */
export function day(offset = 0) {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}
/** The same day as a person types it into a date field: MMDDYYYY. */
export const typed = (date) => `${date.slice(5, 7)}${date.slice(8, 10)}${date.slice(0, 4)}`;

/** Glides to an element, so that a video shows where the page goes. */
export async function show(locator, block = 'center') {
  await locator.first().evaluate((node, at) => node.scrollIntoView({ behavior: 'smooth', block: at }), block);
  await new Promise((resolve) => setTimeout(resolve, 900));
}

export function appsOf(api) {
  let count = 0;
  const digests = {};
  const digest = async (slug) => (digests[slug] ??= (await api('owner', 'GET', `/api/modules/${slug}`)).module.manifest_digest);
  const at = (slug, id = '') => `/api/modules/${slug}/records${id && `/${id}`}`;
  return {
    install: (manifest) => api('owner', 'POST', '/api/modules/sideload', manifest),
    installed: async () => (await api('owner', 'GET', '/api/modules')).modules,
    /** Makes one record and returns its id. */
    async add(person, slug, collection, data, relations = {}) {
      count += 1;
      const made = await api(person, 'POST', at(slug), { collection_key: collection, data, relations, expected_manifest_digest: await digest(slug), idempotency_key: `evidence-record-${count}` });
      return made.record?.id ?? made.mutation?.record_id;
    },
    /** Changes one record, against the version it has now. */
    async change(person, slug, id, patch) {
      count += 1;
      const now = (await api(person, 'GET', at(slug, id))).record;
      return api(person, 'PATCH', at(slug, id), { patch, expected_revision: now.revision, expected_manifest_digest: await digest(slug), idempotency_key: `evidence-change-${count}` });
    },
    record: async (slug, id) => (await api('owner', 'GET', at(slug, id))).record,
    /** Every record of one type, as the server has them now. */
    async records(slug, collection) {
      const all = [];
      let cursor = null;
      do {
        const page = await api('owner', 'GET', `${at(slug)}?collection_key=${collection}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        all.push(...page.records);
        cursor = page.next_cursor;
      } while (cursor);
      return all;
    },
  };
}

/** A small app of the made-up studio: who it buys from, what that costs and when it renews. */
export const SUPPLIERS = {
  schema_version: '1', id: 'workspace.suppliers', slug: 'suppliers', version: '1.0.0', name: 'Suppliers',
  description: 'Who we buy from, what it costs and when it renews.', icon: 'briefcase',
  collections: [{
    key: 'suppliers', name: 'Suppliers', singular_name: 'Supplier',
    fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'status', label: 'Status', type: 'single_select', required: true, default: 'in_use', options: [
        { value: 'trying_out', label: 'Trying out' }, { value: 'in_use', label: 'In use' }, { value: 'paused', label: 'Paused' }, { value: 'ended', label: 'Ended' },
      ] },
      { key: 'contact_email', label: 'Contact email', type: 'email' },
      { key: 'monthly_cost', label: 'Cost per month', type: 'number' },
      { key: 'renews_on', label: 'Renews on', type: 'date' },
      { key: 'labels', label: 'Labels', type: 'tags' },
      { key: 'notes', label: 'Notes', type: 'long_text' },
    ],
    search: { title_field: 'name', subtitle_fields: ['contact_email'], fields: ['name', 'contact_email', 'notes'] },
    views: [
      { key: 'all', name: 'All suppliers', type: 'table', fields: ['name', 'status', 'monthly_cost', 'renews_on', 'contact_email'] },
      { key: 'renewals', name: 'Renewals', type: 'timeline', start_field: 'renews_on', fields: ['name', 'status'] },
      { key: 'form', name: 'Add a supplier', type: 'form', fields: ['name', 'contact_email', 'monthly_cost', 'renews_on', 'status', 'labels', 'notes'] },
      { key: 'detail', name: 'Supplier', type: 'detail', fields: ['status', 'contact_email', 'monthly_cost', 'renews_on', 'labels', 'notes'] },
    ],
  }],
  navigation: { default_collection: 'suppliers', default_view: 'all' },
};
