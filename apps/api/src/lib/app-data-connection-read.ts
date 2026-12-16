import {and,eq} from 'drizzle-orm';
import {appConnectionSessions} from '@deft/db/schema';
import {appConnectionForms} from '../../../../packages/db/src/schema/app-connection-forms.js';
import {toolCommand,boundToolRead,checkToolReadStart,toolEvidenceError} from './app-integration-tool-authority.js';
import type {AppRunTransaction} from './app-run-repository.js';
import {db} from './db.js';
import {AppConnectionSessionRecordSchema,type AppConnectionSessionLocator} from './app-connection-session-service.js';
import {validateStoredFormConnection} from './app-connection-form-fence.js';

/** Read-only data admission. The nullable journal locator is observed afresh on
 * every read, including the final revision fence. OAuth's common absent-journal
 * case needs no transaction; a present journal retains its existing share lock
 * and exact carrier validation. This reader never authorizes provider I/O or a
 * mutation and never caches a presence/absence decision. */
export async function readSavedAppDataConnection(locator:AppConnectionSessionLocator,strictToolRead=false,expiresAt?:number,started=Date.now(),supplied?:AppRunTransaction){
 if(strictToolRead)checkToolReadStart(expiresAt,started);
 const [row]=await toolCommand(supplied??db).select({record:appConnectionSessions.record,form_session_id:appConnectionForms.session_id})
  .from(appConnectionSessions).leftJoin(appConnectionForms,and(
   eq(appConnectionForms.org_id,appConnectionSessions.org_id),
   eq(appConnectionForms.owner_user_id,appConnectionSessions.owner_user_id),
   eq(appConnectionForms.session_id,appConnectionSessions.session_id)))
  .where(and(eq(appConnectionSessions.org_id,locator.org_id),
   eq(appConnectionSessions.owner_user_id,locator.owner_user_id),eq(appConnectionSessions.session_id,locator.session_id))).limit(1);
 if(!row)return null;
 const parsed=AppConnectionSessionRecordSchema.safeParse(row.record);
 if(!parsed.success){
  if(strictToolRead)toolEvidenceError(parsed.error);
  throw parsed.error;
 }
 const record=parsed.data;
 if(row.form_session_id!==null){
  const validate=async(tx:AppRunTransaction)=>{
   if(strictToolRead&&!supplied)await boundToolRead(tx,expiresAt,started);
   return validateStoredFormConnection(tx,locator,record,strictToolRead);
  };
  try{await (supplied?validate(supplied):db.transaction(validate));}
  catch(error){
   if(strictToolRead)toolEvidenceError(error);
   throw error;
  }
 }
 return record;
}
