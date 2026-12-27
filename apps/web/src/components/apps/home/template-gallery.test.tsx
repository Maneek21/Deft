import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { APP_TEMPLATES, getAppTemplate, type AppTemplate } from '@/lib/app-templates';
import { sampleModuleRecords } from '@/lib/app-template-preview';
import { normalizeModuleManifest } from '@/lib/modules';
import { TemplateGallery } from './template-gallery';
import { TemplatePreview } from './template-preview';

const noop = () => {};
const hiring = getAppTemplate('hiring-pipeline')!;
const gallery = (templates: AppTemplate[]) => render(<TemplateGallery templates={templates} busy={false} onInstall={noop} />);
const preview = (template: AppTemplate) => render(<TemplatePreview template={template} busy={false} locked={false} onClose={noop} onInstall={noop} />);
const copyOf = (key: string, shelf: AppTemplate['shelf']): AppTemplate => ({ ...hiring, key, name: key, shelf });

test('the first shelf is open, and "More starters" is closed and says how many it holds', () => {
  const html = gallery([copyOf('one', 'first'), copyOf('two', 'more'), copyOf('three', 'more')]);
  assert.match(html, /Preview the one template/);
  assert.doesNotMatch(html, /Preview the (two|three) template/);
  assert.match(html, /<button[^>]*aria-expanded="false"[^>]*>.*More starters.*2/);
  assert.doesNotMatch(gallery([copyOf('one', 'first')]), /More starters/);
});

test('sample records read as records, and a link reads as the title of the record it points at', () => {
  const records = sampleModuleRecords(hiring, normalizeModuleManifest(hiring.manifest));
  assert.equal(records.length, hiring.samples.length);
  assert.equal(new Set(records.map(({ id }) => id)).size, records.length);
  const dana = records.find(({ data }) => data.name === 'Dana W.')!;
  assert.deepEqual(dana.relations, [{ fieldKey: 'role_id', records: [{ id: records[0]!.id, collectionKey: 'roles', label: 'Product designer' }] }]);
  // "today-3" is a real day in the preview, as it is after an install.
  assert.match(String(dana.data.next_step_on), /^\d{4}-\d{2}-\d{2}$/);
});

test('what a sample leaves out has the default of the app file, as after an install', () => {
  const interviews = getAppTemplate('user-interviews')!;
  const manifest = normalizeModuleManifest(interviews.manifest);
  const ruth = sampleModuleRecords(interviews, manifest).find(({ data }) => data.name === 'Ruth A.')!;
  assert.equal(interviews.samples.find(({ data }) => data.name === 'Ruth A.')!.data.may_quote, undefined);
  assert.equal(ruth.data.may_quote, 'not_asked');
});

test('the look before adding starts with the name the app will get, and the questions use it', () => {
  const vendors = getAppTemplate('vendor-tracker')!;
  const html = render(<TemplatePreview template={vendors} busy={false} locked={false} nameFor={(name) => `${name} 2`} onClose={noop} onInstall={noop} />);
  assert.match(html, /<input[^>]*value="Vendor tracker 2"/);
  assert.match(preview(vendors), /Look in the app “Vendor tracker”/);
});

test('every starter previews what it is for, its record types and its own samples on the board', () => {
  for (const template of APP_TEMPLATES) {
    const html = preview(template);
    assert.ok(html.includes(template.description.replaceAll('&', '&amp;')), template.key);
    for (const collection of template.manifest.collections) assert.ok(html.includes(`>${collection.name}<`), `${template.key}: ${collection.name}`);
    const main = template.manifest.navigation!.default_collection;
    const title = template.manifest.collections.find(({ key }) => key === main)!.search!.title_field;
    const samples = template.samples.filter(({ collection }) => collection === main);
    assert.ok(samples.length > 0, template.key);
    for (const sample of samples) assert.ok(html.includes(String(sample.data[title])), `${template.key}: ${sample.data[title]}`);
    assert.match(html, /Everyone in the workspace except guests can see and change these records\./);
    assert.match(html, /Nothing is installed until you press Install\./);
    assert.match(html, new RegExp(`Add the ${template.samples.length} sample records`));
    assert.doesNotMatch(html.replace(/<[^>]+>/g, ' '), /\b(modules?|collections?|manifests?)\b/i, template.key);
    // Read only: no card leads anywhere, and nothing on the board changes a record.
    assert.doesNotMatch(html, /<a |Next action|Change stage/);
  }
});

test('the preview offers questions for Defty with where to turn its access on', () => {
  const html = preview(hiring);
  assert.equal((html.match(/aria-label="Copy the question: /g) ?? []).length, 3);
  assert.match(html, /Settings, then Apps.*Defty and agents.*Read/);
  assert.match(html, /Defty lists and drafts\. It sends nothing\./);
  assert.doesNotMatch(preview({ ...hiring, key: 'no-questions' }), /Ask Defty/);
});
