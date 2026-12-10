import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sheetsEnabled, visibleDocumentKindCondition } from '../src/lib/sheets-flag.js';

function withEnv(vars: { DEFT_SHEETS_ENABLED?: string; NODE_ENV?: string }, fn: () => void) {
  const prevFlag = process.env.DEFT_SHEETS_ENABLED;
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    if (vars.DEFT_SHEETS_ENABLED === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = vars.DEFT_SHEETS_ENABLED;
    if (vars.NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = vars.NODE_ENV;
    fn();
  } finally {
    if (prevFlag === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = prevFlag;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
}

test('DEFT_SHEETS_ENABLED defaults ON in development/test and OFF in production', () => {
  withEnv({ DEFT_SHEETS_ENABLED: undefined, NODE_ENV: 'development' }, () => {
    assert.equal(sheetsEnabled(), true);
    assert.equal(visibleDocumentKindCondition(), undefined);
  });
  withEnv({ DEFT_SHEETS_ENABLED: undefined, NODE_ENV: 'test' }, () => {
    assert.equal(sheetsEnabled(), true);
    assert.equal(visibleDocumentKindCondition(), undefined);
  });
  withEnv({ DEFT_SHEETS_ENABLED: undefined, NODE_ENV: 'production' }, () => {
    assert.equal(sheetsEnabled(), false);
    assert.notEqual(visibleDocumentKindCondition(), undefined);
  });
});

test('DEFT_SHEETS_ENABLED explicit overrides win in every environment', () => {
  for (const on of ['true', 'TRUE', ' 1 ', '1']) {
    withEnv({ DEFT_SHEETS_ENABLED: on, NODE_ENV: 'production' }, () => {
      assert.equal(sheetsEnabled(), true, `expected ON for ${JSON.stringify(on)}`);
    });
  }
  for (const off of ['false', 'FALSE', ' 0 ', '0']) {
    withEnv({ DEFT_SHEETS_ENABLED: off, NODE_ENV: 'development' }, () => {
      assert.equal(sheetsEnabled(), false, `expected OFF for ${JSON.stringify(off)}`);
    });
  }
});

test('unrecognized DEFT_SHEETS_ENABLED value falls back to NODE_ENV default', () => {
  withEnv({ DEFT_SHEETS_ENABLED: 'maybe', NODE_ENV: 'production' }, () => {
    assert.equal(sheetsEnabled(), false);
  });
  withEnv({ DEFT_SHEETS_ENABLED: 'maybe', NODE_ENV: 'development' }, () => {
    assert.equal(sheetsEnabled(), true);
  });
});
