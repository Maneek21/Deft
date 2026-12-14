import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import React from 'react';
import { branchNameKey } from './copy-branch-name-button';
import { RecordKey } from './record-key';

// Exercise the header and its clipboard handler without mounting the task editor.
const source = readFileSync(new URL('./task-detail.tsx', import.meta.url), 'utf8');
const prefix = source.match(/const taskPrefix = [^;]+;/)?.[0] ?? '';
const title = source.match(/!hidePrefixIds && \(\s*(<RecordKey\b[^]*?\/>)/)?.[1];
const copy = source.match(/(const url = [^;]+;\s*navigator\.clipboard\.writeText\(url\);)/)?.[1];
assert.ok(title && copy);
const script = ts.transpileModule(`${prefix}\n${copy}\n(${title})`, {
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
}).outputText;

function taskReference(project_prefix: string) {
  let link = '';
  const label = vm.runInNewContext(script, {
    React, branchNameKey, RecordKey, projectPrefix: 'REF', task: { project_prefix, number: 42 },
    window: { location: { origin: 'https://workspace.test' } },
    navigator: { clipboard: { writeText: (url: string) => { link = url; } } },
  });
  assert.equal(label.type, RecordKey);
  return { title: label.props.value, link };
}

test('the task title and Copy link keep the task’s project when another project is selected', () => {
  assert.deepEqual(taskReference('OPS'), { title: 'OPS-42', link: 'https://workspace.test/tasks?task=OPS-42' });
});

test('the selected project supplies a missing task prefix', () => {
  assert.deepEqual(taskReference(''), { title: 'REF-42', link: 'https://workspace.test/tasks?task=REF-42' });
});
