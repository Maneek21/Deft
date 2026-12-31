import {tasks,taskActivity} from '@deft/db/schema';
import type {AppRunTransaction} from './app-run-repository.js';
import {reserveNextTaskNumber} from './task-numbering.js';
import {newTaskPlaceSql} from './task-place.js';
import {newTaskChanges,startTaskRules} from './task-rules.js';
import {taskPrioritySchema,taskStatusSchema} from './task-priority.js';
/** Parses an ISO date or datetime string without V8 calendar rollover (e.g. rejects 2026-02-30). */
export function parseStrictTaskDate(value:string):Date|null{
 const trimmed=value.trim();
 const match=/^(\d{4})-(\d{2})-(\d{2})(?:$|[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?$)/.exec(trimmed);
 if(!match)return null;
 const year=Number(match[1]),month=Number(match[2]),day=Number(match[3]);
 if(year<1||month<1||month>12||day<1||day>31)return null;
 const check=new Date(Date.UTC(year,month-1,day));
 if(check.getUTCFullYear()!==year||check.getUTCMonth()+1!==month||check.getUTCDate()!==day)return null;
 const parsed=new Date(trimmed);
 return Number.isFinite(parsed.getTime())?parsed:null;
}
/** Transaction-capable extraction of the existing route constructor. Caller
 * retains project/assignee checks and runs its existing notifications afterward. */
export async function createNativeTask(tx:AppRunTransaction,input:{org_id:string;project_id:string;user_id:string;title:string;
 description?:string|null;status?:string|null;priority?:string|null;assignee_id?:string|null;due_date?:string|null;sort_order?:number|null;
 source_message_id?:string|null;parent_task_id?:string|null;metadata?:Record<string,unknown>|null}){
 // Callers validate first (REST schema, App Kit task details); this is the
 // last check before the task_priority and task_status enums, with the same
 // shared schemas.
 if(input.priority!=null&&!taskPrioritySchema.safeParse(input.priority).success)throw Error('INVALID_TASK_PRIORITY');
 if(input.status!=null&&!taskStatusSchema.safeParse(input.status).success)throw Error('INVALID_TASK_STATUS');
 let dueDate:Date|undefined;
 if(input.due_date){
  const trimmed=input.due_date.trim();
  const match=/^(\d{4})-(\d{2})-(\d{2})(?:$|[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?$)/.exec(trimmed);
  if(!match)throw Error('INVALID_TASK_DUE_DATE');
  const year=Number(match[1]),month=Number(match[2]),day=Number(match[3]);
  const cal=new Date(Date.UTC(year,month-1,day));
  const parsedDue=new Date(trimmed);
  if(year<1||month<1||month>12||day<1||day>31||cal.getUTCFullYear()!==year||cal.getUTCMonth()+1!==month||cal.getUTCDate()!==day||!Number.isFinite(parsedDue.getTime()))throw Error('INVALID_TASK_DUE_DATE');
  dueDate=parsedDue;
 }
 const number=await reserveNextTaskNumber({projectId:input.project_id,orgId:input.org_id,executor:tx});
 const [task]=await tx.insert(tasks).values({org_id:input.org_id,project_id:input.project_id,number,title:input.title,
  description:input.description||undefined,status:(input.status||'backlog') as typeof tasks.$inferInsert.status,
  priority:(input.priority||'p2') as typeof tasks.$inferInsert.priority,assignee_id:input.assignee_id??undefined,
  created_by:input.user_id,due_date:dueDate,sort_order:input.sort_order??newTaskPlaceSql(input.org_id,input.project_id),
  source_message_id:input.source_message_id||undefined,parent_task_id:input.parent_task_id||undefined,metadata:input.metadata??undefined}).returning();
 if(!task)throw Error('TASK_CREATE_FAILED');await tx.insert(taskActivity).values({org_id:input.org_id,task_id:task.id,user_id:input.user_id,action:'created'});
 await startTaskRules(tx,{orgId:input.org_id,actorUserId:input.user_id,changes:newTaskChanges([task])});return task;
}
