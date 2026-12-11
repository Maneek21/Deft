import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { docsImportExportEnabled } from '../src/lib/docs-import-export-flag.js';
import { hideDisabledSpreadsheetsMiddleware } from '../src/lib/sheets-flag.js';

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

test('DEFT_DOCS_IMPORT_EXPORT_ENABLED unset: ON in every environment, production included', () => {
  withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: undefined, NODE_ENV: 'development' }, () => {
    assert.equal(docsImportExportEnabled(), true);
  });
  withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: undefined, NODE_ENV: 'test' }, () => {
    assert.equal(docsImportExportEnabled(), true);
  });
  withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: undefined, NODE_ENV: 'production' }, () => {
    assert.equal(docsImportExportEnabled(), true);
  });
  withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: undefined, NODE_ENV: undefined }, () => {
    assert.equal(docsImportExportEnabled(), true);
  });
});

test('DEFT_DOCS_IMPORT_EXPORT_ENABLED explicit overrides win in every environment', () => {
  for (const on of ['true', 'TRUE', ' 1 ', '1']) {
    withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: on, NODE_ENV: 'production' }, () => {
      assert.equal(docsImportExportEnabled(), true, `expected ON for ${JSON.stringify(on)}`);
    });
  }
  for (const off of ['false', 'FALSE', ' 0 ', '0']) {
    for (const NODE_ENV of ['development', 'production']) {
      withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: off, NODE_ENV }, () => {
        assert.equal(docsImportExportEnabled(), false, `expected OFF for ${JSON.stringify(off)} in ${NODE_ENV}`);
      });
    }
  }
});

test('unrecognized DEFT_DOCS_IMPORT_EXPORT_ENABLED value falls back to the default, ON', () => {
  withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: 'yes', NODE_ENV: 'production' }, () => {
    assert.equal(docsImportExportEnabled(), true);
  });
  withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: 'no', NODE_ENV: 'development' }, () => {
    assert.equal(docsImportExportEnabled(), true);
  });
  withEnv({ DEFT_DOCS_IMPORT_EXPORT_ENABLED: '', NODE_ENV: 'production' }, () => {
    assert.equal(docsImportExportEnabled(), true);
  });
});

test('hideDisabledSpreadsheetsMiddleware skips static /capabilities and /import paths when DEFT_SHEETS_ENABLED=false', async () => {
  const prevSheets = process.env.DEFT_SHEETS_ENABLED;
  process.env.DEFT_SHEETS_ENABLED = 'false';
  try {
    const app = new Hono<{ Variables: { user: { id: string; org_id: string } } }>();
    app.use('*', async (c, next) => {
      c.set('user', { id: 'u-1', org_id: 'org-1' });
      await next();
    });
    app.use('/api/documents/:id', hideDisabledSpreadsheetsMiddleware);
    app.use('/api/documents/:id/*', hideDisabledSpreadsheetsMiddleware);
    app.get('/api/documents/capabilities', (c) => c.json({ sheets_enabled: false, import_export_enabled: true }));
    app.post('/api/documents/import', (c) => c.json({ ok: true }, 201));

    const capRes = await app.request('http://localhost/api/documents/capabilities');
    assert.equal(capRes.status, 200);
    assert.deepEqual(await capRes.json(), { sheets_enabled: false, import_export_enabled: true });

    const impRes = await app.request('http://localhost/api/documents/import', { method: 'POST' });
    assert.equal(impRes.status, 201);
    assert.deepEqual(await impRes.json(), { ok: true });
  } finally {
    if (prevSheets === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = prevSheets;
  }
});
