import assert from 'node:assert/strict';
import { test } from 'node:test';
import { docsImportExportEnabled } from '../src/lib/docs-import-export-flag.js';

function withEnv(vars: { DEFT_DOCS_IMPORT_EXPORT_ENABLED?: string; NODE_ENV?: string }, fn: () => void) {
  const prevFlag = process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED;
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    if (vars.DEFT_DOCS_IMPORT_EXPORT_ENABLED === undefined) delete process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED;
    else process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED = vars.DEFT_DOCS_IMPORT_EXPORT_ENABLED;
    if (vars.NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = vars.NODE_ENV;
    fn();
  } finally {
    if (prevFlag === undefined) delete process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED;
    else process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED = prevFlag;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
}

test('DEFT_DOCS_IMPORT_EXPORT_ENABLED defaults ON in development/test and OFF in production', () => {
  withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: undefined, NODE_ENV: 'development' }, () => {
    assert.equal(docsImportExportEnabled(), true);
  });
  withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: undefined, NODE_ENV: 'test' }, () => {
    assert.equal(docsImportExportEnabled(), true);
  });
  withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: undefined, NODE_ENV: 'production' }, () => {
    assert.equal(docsImportExportEnabled(), false);
  });
});

test('DEFT_DOCS_IMPORT_EXPORT_ENABLED explicit overrides win in every environment', () => {
  for (const on of ['true', 'TRUE', ' 1 ', '1']) {
    withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: on, NODE_ENV: 'production' }, () => {
      assert.equal(docsImportExportEnabled(), true, `expected ON for ${JSON.stringify(on)}`);
    });
  }
  for (const off of ['false', 'FALSE', ' 0 ', '0']) {
    withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: off, NODE_ENV: 'development' }, () => {
      assert.equal(docsImportExportEnabled(), false, `expected OFF for ${JSON.stringify(off)}`);
    });
  }
});

test('unrecognized DEFT_DOCS_IMPORT_EXPORT_ENABLED value falls back to NODE_ENV default', () => {
  withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: 'yes', NODE_ENV: 'production' }, () => {
    assert.equal(docsImportExportEnabled(), false);
  });
  withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: 'no', NODE_ENV: 'development' }, () => {
    assert.equal(docsImportExportEnabled(), true);
  });
  withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: '', NODE_ENV: 'production' }, () => {
    assert.equal(docsImportExportEnabled(), false);
  });
});
