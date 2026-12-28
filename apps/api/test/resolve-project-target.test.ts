import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  asksWhichProject,
  resolveProjectTargetFromRows,
  type ProjectTargetRow,
} from '../src/lib/resolve-project-target.js';

function project(id: string, name: string, prefix: string): ProjectTargetRow {
  return {
    id,
    name,
    prefix,
    is_archived: false,
    is_deleted: false,
  };
}

const route = project('route', 'Route + Packing Reliability', 'RPR');
const pilot = project('pilot', 'Pilot Marketing Launch', 'MKT');

test('resolves an exact project name to its canonical row', () => {
  const resolution = resolveProjectTargetFromRows([route, pilot], {
    projectName: 'route + packing reliability',
  });
  assert.equal(resolution.status, 'resolved');
  if (resolution.status === 'resolved') assert.equal(resolution.project.id, route.id);
});

test('recovers a complete canonical project name from contaminated planner prose', () => {
  const resolution = resolveProjectTargetFromRows([route, pilot], {
    projectName: 'Route + Packing Reliability Let\'s proceed to create this task. Please provide anything else if needed.',
  });
  assert.equal(resolution.status, 'resolved');
  if (resolution.status === 'resolved') {
    assert.equal(resolution.project.id, route.id);
    assert.equal(resolution.project.name, route.name);
    assert.equal(resolution.project.match_reason, 'name: complete name in text');
  }
});

test('does not echo malformed model output when no project matches', () => {
  const malformed = 'Definitely Not A Project plus generated internal instructions';
  const resolution = resolveProjectTargetFromRows([route, pilot], { projectName: malformed });
  assert.equal(resolution.status, 'missing');
  if (resolution.status === 'missing') assert.equal(resolution.message.includes(malformed), false);
});

test('asks when planner text contains two complete project names', () => {
  const resolution = resolveProjectTargetFromRows([route, pilot], {
    projectName: 'Coordinate Route + Packing Reliability and Pilot Marketing Launch before proceeding.',
  });
  assert.equal(resolution.status, 'ambiguous');
  if (resolution.status === 'ambiguous') {
    assert.deepEqual(new Set(resolution.matches.map((match) => match.id)), new Set([route.id, pilot.id]));
  }
});

test('prefers the more specific exact project in a nested project family', () => {
  const sales = project('sales', 'Sales', 'SAL');
  const internal = project('sales-internal', 'Sales Internal', 'SINT');
  const leadership = project('sales-leadership', 'Sales Leadership', 'SLEAD');
  const resolution = resolveProjectTargetFromRows([sales, internal, leadership], {
    projectName: 'Sales Internal needs a follow-up task.',
  });
  assert.equal(resolution.status, 'resolved');
  if (resolution.status === 'resolved') assert.equal(resolution.project.id, internal.id);
});

test('asks when a short name matches several sibling projects', () => {
  const internal = project('sales-internal', 'Sales Internal', 'SINT');
  const leadership = project('sales-leadership', 'Sales Leadership', 'SLEAD');
  const resolution = resolveProjectTargetFromRows([internal, leadership], { projectName: 'Sales' });
  assert.equal(resolution.status, 'ambiguous');
});

test('a key that is also a word in the name of another project says neither', () => {
  const acme = project('acme', 'Acme search', 'SEO');
  for (const name of ['Birch SEO', 'SEO Birch', 'Birch SEO pages']) {
    const birch = project('birch', name, 'BIR');
    for (const rows of [[acme, birch], [birch, acme]]) {
      const resolution = resolveProjectTargetFromRows(rows, { projectName: 'seo' });
      assert.equal(resolution.status, 'ambiguous', name);
      assert.deepEqual(new Set(resolution.candidates.map((candidate) => candidate.id)), new Set(['acme', 'birch']), name);
    }
    assert.equal(resolveProjectTargetFromRows([acme, { ...birch, is_archived: true }], { projectName: 'SEO' }).status, 'resolved');
  }
  // Also when the name of the first is the word with a picture before it. One whose exact name is said is named.
  const birch = project('birch', 'Birch SEO', 'BIR');
  for (const said of ['SEO', 'SEO project']) {
    const pictured = resolveProjectTargetFromRows([project('acme', '\u{1F50E} SEO', 'SEO'), birch], { projectName: said });
    assert.equal(pictured.status, 'ambiguous', said);
    assert.equal(pictured.candidates.length, 2, said);
    assert.equal(resolveProjectTargetFromRows([project('acme', 'SEO', 'SEO'), birch], { projectName: said }).status, 'resolved', said);
  }
  assert.equal(resolveProjectTargetFromRows([project('acme', 'Acme SEO', 'SEO'), birch], { projectName: 'the Acme SEO project' }).status, 'resolved');
  // A key is the whole text or a task's number, never a word of a longer text or a part of a word.
  for (const other of [birch, project('birch', 'Birch site', 'BIR')]) {
    for (const said of ['SEO project', 'the SEO work', 'Birch SEO work', 'SE']) {
      const found = resolveProjectTargetFromRows([acme, other], { projectName: said });
      assert.equal(found.status === 'resolved' && found.project.id, said.startsWith(other.name) && 'birch', `${said}: ${other.name}`);
    }
    assert.equal(resolveProjectTargetFromRows([acme, other], { projectName: 'SEO-7' }).status, 'resolved');
  }
  // The beginning of a name is asked about too, when it is a word in another name.
  assert.equal(resolveProjectTargetFromRows([acme, project('birch', 'Birch for Acme', 'BIR')], { projectName: 'Acme' }).status, 'ambiguous');
  assert.equal(resolveProjectTargetFromRows([acme, birch], { projectName: 'Acme' }).status, 'resolved');
  // The one with exactly this name stays in the list, however many others have the word.
  const many = ['Cedar SEO', 'Delta SEO', 'Elm SEO', 'Fir SEO', 'SEO'].map((name) => project(name, name, name.slice(0, 3)));
  assert.ok(resolveProjectTargetFromRows([acme, birch, ...many], { projectName: 'SEO' }).candidates.some((candidate) => candidate.id === 'SEO'));
  // A part of a word is no word.
  assert.equal(resolveProjectTargetFromRows([acme, project('birch', 'Birch Seoul', 'BIR')], { projectName: 'SEO' }).status, 'resolved');
});

test('words of a name here and there in a text, and a part of a word, are asked about', () => {
  const acme = project('acme', 'Acme search', 'ACM');
  const birch = project('birch', 'Birch site', 'BIR');
  for (const said of ['Birch search work for Acme', 'search for Acme', 'Acme and its search', 'Ac', 'Acme sea', 'acmesea', 'AcmeSearch']) {
    for (const rows of [[acme, birch], [birch, acme], [acme]]) {
      const asked = resolveProjectTargetFromRows(rows, { projectName: said });
      assert.equal(asked.status, 'ambiguous', said);
      assert.deepEqual(asked.candidates.map((candidate) => candidate.id), ['acme'], said);
      assert.equal(asked.status === 'ambiguous' && asked.message, 'Which project should this task belong to: Acme search?', said);
    }
  }
  for (const said of ['Acme', 'acme search', 'Acme-Search', '"Acme search".', 'the Acme search project', 'ACM', 'ACM-12']) {
    const found = resolveProjectTargetFromRows([birch, acme], { projectName: said });
    assert.equal(found.status === 'resolved' && found.project.id, 'acme', said);
  }
  // The number of a task of one project may be the name of another, written a little differently.
  for (const name of ['ACM12', 'ACM 12', 'ACM-12']) {
    const twelve = project('twelve', name, 'TWE');
    for (const rows of [[acme, twelve], [twelve, acme]]) {
      const asked = resolveProjectTargetFromRows(rows, { projectName: 'ACM-12' });
      assert.equal(asked.status, 'ambiguous', name);
      assert.deepEqual(asked.candidates.map((candidate) => candidate.id).sort(), ['acme', 'twelve'], name);
    }
    assert.equal(resolveProjectTargetFromRows([acme, twelve], { projectName: 'ACM-13' }).status, 'resolved', name);
  }
});

test('a sign that makes another word makes another name', () => {
  const resolved = (rows: ProjectTargetRow[], projectName: string) => {
    const found = resolveProjectTargetFromRows(rows, { projectName });
    return found.status === 'resolved' ? found.project.name : null;
  };
  const sharp = project('sharp', 'C# SDK', 'CSH');
  const plus = project('plus', 'C++ SDK', 'CPP');
  for (const said of ['C++ SDK', 'the C++ SDK project', 'C++', 'C++ SDK, please', 'C']) assert.equal(resolved([sharp], said), null, said);
  assert.deepEqual(['C++ SDK', 'the c# sdk project', 'C++'].map((said) => resolved([sharp, plus], said)), ['C++ SDK', 'C# SDK', 'C++ SDK']);
  const twelve = project('twelve', 'Model 12', 'MOD');
  for (const said of ['Model 1.2', 'the Model 1.2 project', 'Model 1-2', 'Model 1 2', 'Model 1']) assert.equal(resolved([twelve], said), null, said);
  assert.equal(resolved([project('version', 'Model 1.2', 'MOD')], 'model 1.2.'), 'Model 1.2');
  // Letters written together are not the name either, when it has a space.
  for (const [said, ...names] of [['Website', 'Web site', 'Website Birch'], ['Launch 1', 'Launch1', 'Launch 1 Birch'], ['Nova 2-1', 'Nova 21', 'Nova 2']]) {
    const rows = names.map((name) => project(name!, name!, name!.slice(0, 2)));
    for (const order of [rows, [...rows].reverse()]) assert.equal(resolved(order, said!), null, said);
  }
  // Signs between words make no other name.
  for (const said of ['Route+Packing Reliability', 'route packing reliability', 'Route / Packing Reliability']) assert.equal(resolved([route, pilot], said), route.name, said);
});

test('the sign behind a picture in a name is no letter of the name', () => {
  const site = project('site', '\u{1F6E0}\uFE0F Website', 'WEB');
  const bakery = project('bakery', 'Website Bakery', 'BAK');
  for (const rows of [[site, bakery], [bakery, site], [site]]) {
    const resolution = resolveProjectTargetFromRows(rows, { projectName: 'Website' });
    assert.equal(resolution.status, 'resolved');
    if (resolution.status === 'resolved') assert.equal(resolution.project.id, site.id);
  }
});

test('uses a source-space link only when exactly one active project is linked', () => {
  const resolution = resolveProjectTargetFromRows([route, pilot], {
    linkedProjectIds: new Set([route.id]),
  });
  assert.equal(resolution.status, 'resolved');
  if (resolution.status === 'resolved') assert.equal(resolution.project.id, route.id);
});

test('asks instead of choosing the first project when a space has multiple links', () => {
  const resolution = resolveProjectTargetFromRows([route, pilot], {
    linkedProjectIds: new Set([route.id, pilot.id]),
  });
  assert.equal(resolution.status, 'ambiguous');
});

test('an explicit nonexistent target never falls back to the linked project', () => {
  const resolution = resolveProjectTargetFromRows([route, pilot], {
    projectName: 'Nonexistent Expansion Project',
    linkedProjectIds: new Set([route.id]),
  });
  assert.equal(resolution.status, 'missing');
});

test('archived and deleted projects cannot be resolved', () => {
  const archived = { ...route, is_archived: true };
  const deleted = { ...pilot, is_deleted: true };
  assert.equal(resolveProjectTargetFromRows([archived], { projectName: route.name }).status, 'missing');
  assert.equal(resolveProjectTargetFromRows([deleted], { projectName: pilot.name }).status, 'missing');
});

test('its own questions about the project are known as such, and questions about something else are not', () => {
  const rows = [project('search', 'Acme search', 'ACM'), project('shop', 'Acme shop', 'ACS')];
  const own = [{ projectName: 'Acme' }, { projectName: 'Cedar' }, { projectId: 'gone' }].map((args) => resolveProjectTargetFromRows(rows, args));
  for (const resolution of own) {
    assert.notEqual(resolution.status, 'resolved');
    if (resolution.status !== 'resolved') assert.equal(asksWhichProject(resolution.message), true, resolution.message);
  }
  for (const question of ['Which project do you mean?', 'Which of these projects is it for?', 'What is the target project?']) assert.equal(asksWhichProject(question), true, question);
  for (const question of ['Which Maya do you mean?', 'When is it due?', 'What should this task accomplish?', 'Which project member should own it?']) assert.equal(asksWhichProject(question), false, question);
});
