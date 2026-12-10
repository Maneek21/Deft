import assert from 'node:assert/strict';
import test from 'node:test';
import { pdfViewerEnabled } from '../src/lib/pdf-viewer-flag.js';

// The PDF viewer stays off until it passes on real hardware (council ruling 6): unset is off
// in every environment, development and test included; only 'true' or '1' turns it on.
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

test('DEFT_PDF_VIEWER_ENABLED unset is off in every environment', () => {
  for (const env of ['production', 'development', 'test', undefined]) {
    withEnv({ NODE_ENV: env }, () => assert.equal(pdfViewerEnabled(), false, String(env)));
  }
});

test('DEFT_PDF_VIEWER_ENABLED: only true or 1 turns it on', () => {
  for (const on of ['true', '1', ' TRUE ', 'True']) {
    withEnv({ DEFT_PDF_VIEWER_ENABLED: on, NODE_ENV: 'production' }, () => assert.equal(pdfViewerEnabled(), true, JSON.stringify(on)));
  }
  for (const off of ['false', '0', '', 'yes', 'on', '2']) {
    withEnv({ DEFT_PDF_VIEWER_ENABLED: off, NODE_ENV: 'development' }, () => assert.equal(pdfViewerEnabled(), false, JSON.stringify(off)));
  }
});
