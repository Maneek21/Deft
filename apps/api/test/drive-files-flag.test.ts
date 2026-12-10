import assert from 'node:assert/strict';
import { test } from 'node:test';
import { driveFilesEnabled } from '../src/lib/drive-files-flag.js';

function withEnv(vars: { DEFT_DRIVE_FILES_ENABLED?: string; NODE_ENV?: string }, fn: () => void) {
  const prevFlag = process.env.DEFT_DRIVE_FILES_ENABLED;
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    if (vars.DEFT_DRIVE_FILES_ENABLED === undefined) delete process.env.DEFT_DRIVE_FILES_ENABLED;
    else process.env.DEFT_DRIVE_FILES_ENABLED = vars.DEFT_DRIVE_FILES_ENABLED;
    if (vars.NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = vars.NODE_ENV;
    fn();
  } finally {
    if (prevFlag === undefined) delete process.env.DEFT_DRIVE_FILES_ENABLED;
    else process.env.DEFT_DRIVE_FILES_ENABLED = prevFlag;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
}

test('DEFT_DRIVE_FILES_ENABLED unset: on in every environment, production included', () => {
  withEnv({ NODE_ENV: 'development' }, () => assert.equal(driveFilesEnabled(), true));
  withEnv({ NODE_ENV: 'test' }, () => assert.equal(driveFilesEnabled(), true));
  withEnv({}, () => assert.equal(driveFilesEnabled(), true));
  withEnv({ NODE_ENV: 'production' }, () => assert.equal(driveFilesEnabled(), true));
});

test('DEFT_DRIVE_FILES_ENABLED: true/1 and false/0 win in every environment', () => {
  for (const on of ['true', 'TRUE', ' 1 ', '1']) {
    withEnv({ DEFT_DRIVE_FILES_ENABLED: on, NODE_ENV: 'production' }, () => assert.equal(driveFilesEnabled(), true, JSON.stringify(on)));
  }
  for (const off of ['false', 'FALSE', ' 0 ', '0']) {
    withEnv({ DEFT_DRIVE_FILES_ENABLED: off, NODE_ENV: 'development' }, () => assert.equal(driveFilesEnabled(), false, JSON.stringify(off)));
    withEnv({ DEFT_DRIVE_FILES_ENABLED: off, NODE_ENV: 'production' }, () => assert.equal(driveFilesEnabled(), false, JSON.stringify(off)));
  }
});

test('DEFT_DRIVE_FILES_ENABLED: any other value is not recognised and falls back to the default, on', () => {
  for (const other of ['yes', 'on', 'enabled', '']) {
    withEnv({ DEFT_DRIVE_FILES_ENABLED: other, NODE_ENV: 'production' }, () => assert.equal(driveFilesEnabled(), true, JSON.stringify(other)));
    withEnv({ DEFT_DRIVE_FILES_ENABLED: other, NODE_ENV: 'development' }, () => assert.equal(driveFilesEnabled(), true, JSON.stringify(other)));
  }
});
