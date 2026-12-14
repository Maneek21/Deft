import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Pins on the Inbox, split out of lib/theme-contrast.test.ts (170). The colour pairs they rely on
// are measured there; these hold the components to those pairs.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

test('DOCS-UI verify2 V21: the Inbox lane counts inherit the pill\'s colours', () => {
  // The Inbox lane counts inherit the pill's colours: the span has no class but its margin, no style, no colour.
  const inbox = read('../app/(app)/inbox/page.tsx');
  const lanes = inbox.slice(inbox.indexOf('aria-label="Inbox lanes"'), inbox.indexOf('</nav>', inbox.indexOf('aria-label="Inbox lanes"')));
  for (const lane of ['needs_you', 'updates']) {
    assert.match(lanes, new RegExp(`<button type="button" onClick=\\{\\(\\) => setTab\\('${lane}'\\)\\} className="deft-pill" data-active=\\{tab === '${lane}'\\}[^>]*>\\s*[^<{]+\\s*\\{counts\\.${lane}\\.count > 0 && <span className="ml-1">\\{counts\\.${lane}\\.count\\}</span>\\}`), `the ${lane} count inherits the pill`);
  }
  for (const lane of ['needs_you', 'updates']) {
    const start = lanes.indexOf(`setTab('${lane}')`);
    const button = lanes.slice(lanes.lastIndexOf('<button', start), lanes.indexOf('</button>', start));
    assert.doesNotMatch(button, /opacity|style=|text-\[(?:#|var|rgb)|text-(?:white|black|gray)|bg-/, `no fade or colour override on the ${lane} lane`);
  }
});
