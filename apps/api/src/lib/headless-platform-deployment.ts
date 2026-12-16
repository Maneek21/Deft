import { constants, lstatSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { AppConnectionSessionRegistry, AppConnectionSessionRegistryConfigSchema, connectionProfileDigest } from './app-connection-session-registry.js';

const refused=()=>Error('APP_INTEGRATION_TOOL_ACCESS_DENIED');

// Validate the complete config (including self-hosted restrictions) before
// excluding templates. Never expand trusted successors for a personal call.
export function directRegistry(raw:unknown){
  const config=AppConnectionSessionRegistryConfigSchema.parse(raw);
  new AppConnectionSessionRegistry(config);
  const registry=new AppConnectionSessionRegistry({schema_version:config.schema_version,entries:config.entries});
  // The batch reader only returns the scope. Match against the validated
  // direct profile in this single file snapshot, without exposing it.
  return Object.assign(registry,{supports(scope:Parameters<typeof registry.protocol>[0],transport:unknown){
    const entry=config.entries.find(e=>e.org_id===scope.org_id&&e.installation_id===scope.installation_id
      &&e.runtime_registration_id===scope.runtime_registration_id&&e.runtime_epoch===scope.runtime_epoch
      &&e.profile.operator_user_id===scope.operator_user_id&&connectionProfileDigest(e.profile)===scope.profile_digest);
    if(!entry)return false;
    registry.integrationToolRuntime(scope,entry.profile);
    return registry.transportDigest(scope.org_id,scope.installation_id,entry.profile)===transport;
  }});
}

export async function directDeployment(){
  const path=process.env.DEFT_APP_CONNECTION_HTTP_CONFIG;
  if(!path||!isAbsolute(path))throw refused();
  try{
    const initial=lstatSync(path,{bigint:true});
    if(!initial.isFile()||initial.size>131072n||process.platform!=='win32'&&(initial.mode&0o077n)!==0n)throw refused();
    const same=(stat:BigIntStats)=>{
      if(!stat.isFile()||stat.dev!==initial.dev||stat.ino!==initial.ino||stat.size!==initial.size
        ||stat.mode!==initial.mode||stat.ctimeNs!==initial.ctimeNs||stat.mtimeNs!==initial.mtimeNs)throw refused();
    };
    const verify=()=>{
      try{
        if(process.env.DEFT_APP_CONNECTION_HTTP_CONFIG!==path)throw refused();
        same(lstatSync(path,{bigint:true}));
      }catch{throw refused();}
    };
    const file=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
    const bytes=Buffer.alloc(Number(initial.size)+1);
    try{
      same(await file.stat({bigint:true}));
      let offset=0;
      while(offset<bytes.length){
        const {bytesRead}=await file.read(bytes,offset,bytes.length-offset,offset);
        if(!bytesRead)break;
        offset+=bytesRead;
      }
      if(offset!==bytes.length-1)throw refused();
      same(await file.stat({bigint:true}));
    }finally{await file.close();}
    const registry=directRegistry(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,-1))));
    verify();
    return {registry,verify,supports:registry.supports};
  }catch{throw refused();}
}
