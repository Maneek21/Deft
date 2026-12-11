import { and, eq } from 'drizzle-orm';
import { attentionItems } from '@deft/db/schema';
import { db, closeDb } from '../../src/lib/db.js';
import { attentionPushPayload } from '../../src/lib/web-push.js';
import { safeTestDatabaseUrl } from './safe-test-database.js';

// Evidence helper: prints, as one JSON line, the exact push payload the
// product would send now for one attention item (attentionPushPayload, the
// function the alert sender calls per device at send time). Read-only.
//   tsx test/fixtures/capture-native-mention-push.ts <org id> <attention item id>

if (!safeTestDatabaseUrl()) throw new Error('Evidence helpers require an explicitly disposable test database');
const [orgId, itemId] = process.argv.slice(2);
if (!orgId || !itemId) throw new Error('usage: capture-native-mention-push.ts <org id> <attention item id>');
try {
  const [item] = await db.select().from(attentionItems).where(and(eq(attentionItems.id, itemId), eq(attentionItems.org_id, orgId)));
  if (!item) throw new Error('no such attention item');
  console.log(`PAYLOAD ${await attentionPushPayload(item)}`);
} finally {
  await closeDb();
}
