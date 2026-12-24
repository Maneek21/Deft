import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chooseSuggestion, dateSuggestions, filterParams, isDay, nextSearchStep, removeToken, withFilter, type FilterSuggestion, type SearchFilter,
} from './search-filters';

/** The step for `text`, with the caret where `|` stands, or at the end. */
const step = (text: string) => {
  const at = text.indexOf('|');
  return nextSearchStep(text.replaceAll('|', ''), at < 0 ? text.length : at);
};
const kindOf = (text: string) => {
  const found = step(text);
  return found.kind === 'search' ? 'search' : `${found.kind} ${found.token.key}=${found.token.value}`;
};

test('a colon in ordinary text stays ordinary text', () => {
  for (const text of ['fix: login', '10:30', 'https://deft.test/a?from=b', 'http://in:80/', 'login:from:me', 'check-in:today', 'in: the end ', 'From: Asha',
    'from: ', 'before: noon', 'before:lunch ', 'after:all is said', '"from:me" ', 'about:blank', 'fromme', 'from', '']) {
    assert.equal(kindOf(text), 'search', text);
  }
});

test('while a filter is typed, its value is suggested; after a space or a closing quote it is looked up', () => {
  assert.equal(kindOf('from:'), 'suggest from=');
  assert.equal(kindOf('from:as'), 'suggest from=as');
  assert.equal(kindOf('launch In:gen'), 'suggest in=gen');
  assert.equal(kindOf('from:as| launch'), 'suggest from=as');
  assert.equal(kindOf('from:| launch'), 'suggest from=');
  assert.equal(kindOf('from:asha '), 'resolve from=asha');
  assert.equal(kindOf('from:asha launch'), 'resolve from=asha');
  assert.equal(kindOf('from:"Asha R'), 'suggest from=Asha R');
  assert.equal(kindOf('from:"Asha Rao"'), 'resolve from=Asha Rao');
  assert.equal(kindOf('from:“Asha Rao” plan'), 'resolve from=Asha Rao');
  assert.equal(kindOf('from:me in:general '), 'resolve from=me');
  assert.equal(kindOf('before:'), 'suggest before=');
  assert.equal(kindOf('before:2026-1'), 'suggest before=2026-1');
  assert.equal(kindOf('before:2026-12-31'), 'resolve before=2026-12-31');
  assert.equal(kindOf('after:2026-02-30'), 'suggest after=2026-02-30');
  assert.equal(kindOf('after:2026-02-30 x'), 'badDate after=2026-02-30');
  assert.equal(kindOf('after:3pm x'), 'badDate after=3pm');
});

test('days are real days', () => {
  for (const day of ['2026-12-31', '2024-02-29']) assert.ok(isDay(day), day);
  for (const day of ['2026-02-29', '2026-13-01', '0000-01-01', '9999-01-01', '2026-1-1', '']) assert.ok(!isDay(day), day);
  assert.deepEqual(dateSuggestions('', '2026-03-02').map((s) => [s.name, s.id]), [
    ['Today', '2026-03-02'], ['Yesterday', '2026-03-01'], ['7 days ago', '2026-02-23'], ['30 days ago', '2026-01-31'],
  ]);
  assert.deepEqual(dateSuggestions('2026-02', '2026-03-02').map((s) => s.id), ['2026-02-23']);
  assert.deepEqual(dateSuggestions('Yes', '2026-03-02').map((s) => s.name), ['Yesterday']);
});

test('taking a filter out of the text leaves the other words', () => {
  const take = (text: string) => {
    const found = step(text);
    if (found.kind === 'search') throw new Error('no filter');
    return removeToken(text.replaceAll('|', ''), found.token);
  };
  assert.deepEqual(take('from:me launch'), { text: 'launch', caret: 0 });
  assert.deepEqual(take('launch from:me'), { text: 'launch ', caret: 7 });
  assert.deepEqual(take('launch from:me| plan'), { text: 'launch plan', caret: 7 });
  assert.deepEqual(take('from:me'), { text: '', caret: 0 });
});

test('a typed name is taken only when it fits one', () => {
  const item = (id: string, match: FilterSuggestion['match']): FilterSuggestion => ({ id, name: id, kind: 'human', detail: null, match });
  assert.equal(chooseSuggestion([item('a', 'exact'), item('b', 'word')])?.id, 'a');
  assert.equal(chooseSuggestion([item('a', 'word'), item('b', 'part')])?.id, 'a');
  assert.equal(chooseSuggestion([item('a', 'exact'), item('b', 'exact')]), null);
  assert.equal(chooseSuggestion([item('a', 'word'), item('b', 'word')]), null);
  assert.equal(chooseSuggestion([item('a', 'part')]), null);
  assert.equal(chooseSuggestion([]), null);
});

test('one filter of each kind, and what is asked of the server', () => {
  const from: SearchFilter = { key: 'from', value: 'u1', label: 'Asha' };
  let filters = withFilter([], { key: 'before', value: '2026-01-02', label: '2026-01-02' });
  filters = withFilter(filters, from);
  filters = withFilter(filters, { ...from, value: 'u2' });
  assert.deepEqual(filters.map((f) => [f.key, f.value]), [['from', 'u2'], ['before', '2026-01-02']]);
  assert.equal(filterParams(filters, 'Asia/Kolkata'), '&author_id=u2&before=2026-01-02&tz=Asia%2FKolkata');
  assert.equal(filterParams([from, { key: 'in', value: 's 1', label: 'x' }], 'UTC'), '&author_id=u1&space_id=s%201');
  assert.equal(filterParams([], 'UTC'), '');
});
