export const rows = [];
export const db = {
  insert:table=>({values:data=>rows.push({table,data})}),
  select:()=>({from:()=>({where:async()=>[]})}),
};
export const users='users', orgMembers='members', agentEmployees='employees';
export const projects={},tasks={},documents={},drives={},driveMembers={},appResourceProjections={};
export const issueEmployeeToken=()=> 'issued', randomToken=prefix=>prefix+'_fixture';
export const humanModuleActor=value=>value, installModuleFromManifest=()=>({}), updateModuleInstallation=()=>{};
const record={id:'id',resource_id:'module_record:id',data:{name:'Sample vendor'}};
export const createModuleRecord=()=>({record});
export async function getModuleRecord(actor){
  if(actor.role==='guest') throw Object.assign(Error(),{code:'MODULE_NOT_FOUND',status:404});
  return record;
}
export const getAppRunRuntime=0,shutdownAppRunRuntime=0,createWebSession=0,issuePersonalMcpToken=0,
  appPrivateMcpRoutes=0,createReviewedResourceSyncFixture=0,REMOTE_MCP_DEFAULT_READ_SCOPES=[],visibleTaskCondition=0;
