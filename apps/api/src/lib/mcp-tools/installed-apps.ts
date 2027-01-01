import {textResult,errorResult,type ToolResult} from './types.js';
import type {HumanToolContext} from './human.js';
import type {InstalledToolSchema} from '../app-installed-tool-discovery.js';
import {InstalledToolNotFoundError} from '../installed-tool-not-found.js';
type Principal={principal_kind?:string;org_id:string;user_id:string;token_id?:string};
type Discover=(caller:{kind:'personal_mcp';org_id:string;user_id:string;token_id:string},reserved:Iterable<string>)=>Promise<InstalledToolSchema[]>;
export async function discoverPersonalInstalledTools(principal:Principal,reserved:Iterable<string>=[],discover:Discover=async(caller,names)=>{
 const {installedToolSchemas}=await import('../app-installed-tool-discovery.js');return installedToolSchemas(caller,names);
}){
 if(principal.principal_kind!=='human'||!principal.token_id)return [];
 return discover({kind:'personal_mcp',org_id:principal.org_id,user_id:principal.user_id,token_id:principal.token_id},reserved);
}
/** The two answers to a name that is no tool of this person. `isUnknownInstalledTool` knows them by the object, so what a tool itself answers is never taken for them. */
const NO_PERSONAL_KEY:ToolResult=Object.freeze(errorResult('Installed App tools require an independently granted personal MCP credential'));
const NOT_FOUND:ToolResult=Object.freeze(errorResult('APP_INSTALLED_TOOL_UNAVAILABLE'));
export const isUnknownInstalledTool=(result:ToolResult)=>result===NO_PERSONAL_KEY||result===NOT_FOUND;
export async function executePersonalInstalledTool(name:string,input:unknown,ctx:HumanToolContext){
 if(ctx.principal_kind!=='human'||!ctx.token_id)return NO_PERSONAL_KEY;
 try{const {executeInstalledTool}=await import('../app-installed-tool-discovery.js');return textResult(await executeInstalledTool(name,input,{kind:'personal_mcp',org_id:ctx.org_id,user_id:ctx.user_id,token_id:ctx.token_id}));}
 catch(error){return error instanceof InstalledToolNotFoundError?NOT_FOUND:errorResult('APP_INSTALLED_TOOL_UNAVAILABLE');}
}
