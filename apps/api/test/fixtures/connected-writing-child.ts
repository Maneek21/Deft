// A server of its own that asks one question and is killed while it runs
// (connected-writing-tool-db.test.ts). It says when the provider was asked.
import { writeForApp } from '../../src/lib/connected-writing.js';

const [orgId, userId, request, to] = process.argv.slice(2) as [string, string, string, string];
void writeForApp({ org_id: orgId, user_id: userId, principal_kind: 'oauth', client_id: 'child' }, { request, to, wish: 'Say yes', text: 'Can we meet?' });
