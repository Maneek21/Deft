import assert from 'node:assert/strict';
import test from 'node:test';
import { pdfViewerEnabled } from '../src/lib/pdf-viewer-flag.js';

// The PDF viewer is on by default (the owner's decision of 11 Dec 2026), with the semantics of
// DEFT_DRIVE_FILES_ENABLED in every environment: only 'false' or '0' switch it off; 'true' or '1'
// and anything else, or unset, leave it on.
function withEnv(vars: { DEFT_PDF_VIEWER_ENABLED?: string; NODE_ENV?: string }, fn: () => void) {
  const prevFlag = process.env.DEFT_PDF_VIEWER_ENABLED;
  const prevEnv = process.env.NODE_ENV;
  try {
    if (vars.DEFT_PDF_VIEWER_ENABLED === undefined) delete process.env.DEFT_PDF_VIEWER_ENABLED;
    else process.env.DEFT_PDF_VIEWER_ENABLED = vars.DEFT_PDF_VIEWER_ENABLED;
    if (vars.NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = vars.NODE_ENV;
    fn();
  } finally {
    if (prevFlag === undefined) delete process.env.DEFT_PDF_VIEWER_ENABLED;
    else process.env.DEFT_PDF_VIEWER_ENABLED = prevFlag;
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }
}

test('DEFT_PDF_VIEWER_ENABLED unset is on in every environment, production included', () => {
  for (const env of ['production', 'development', 'test', undefined]) {
    withEnv({ NODE_ENV: env }, () => assert.equal(pdfViewerEnabled(), true, String(env)));
  }
});

test('DEFT_PDF_VIEWER_ENABLED: false or 0 (trimmed, any case) switch it off', () => {
  for (const env of ['production', 'development']) {
    for (const off of ['false', '0', ' FALSE ', 'False', ' 0 ']) {
      withEnv({ DEFT_PDF_VIEWER_ENABLED: off, NODE_ENV: env }, () => assert.equal(pdfViewerEnabled(), false, `${env} ${JSON.stringify(off)}`));
    }
  }
});

test('DEFT_PDF_VIEWER_ENABLED: true or 1 is on', () => {
  for (const on of ['true', '1', ' TRUE ', 'True']) {
    withEnv({ DEFT_PDF_VIEWER_ENABLED: on, NODE_ENV: 'production' }, () => assert.equal(pdfViewerEnabled(), true, JSON.stringify(on)));
  }
});

test('DEFT_PDF_VIEWER_ENABLED: any other value, such as off or no, leaves it on', () => {
  for (const other of ['off', 'no', 'OFF', '', '   ', 'yes', 'on', '2', 'disabled']) {
    withEnv({ DEFT_PDF_VIEWER_ENABLED: other, NODE_ENV: 'production' }, () => assert.equal(pdfViewerEnabled(), true, JSON.stringify(other)));
  }
});
