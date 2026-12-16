import { constants, lstatSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { AppConnectionSessionRegistry, AppConnectionSessionRegistryConfigSchema } from './app-connection-session-registry.js';

const refused=()=>Error('APP_INTEGRATION_TOOL_ACCESS_DENIED');

// Validate the complete config (including self-hosted restrictions) before
// excluding templates. Never expand trusted successors for a personal call.
export function directRegistry(raw:unknown){
  const config=AppConnectionSessionRegistryConfigSchema.parse(raw);
  new AppConnectionSessionRegistry(config);
  return new AppConnectionSessionRegistry({schema_version:config.schema_version,entries:config.entries});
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
    const registry=directRegistry(JSON.parse(bytes.toString('utf8',0,bytes.length-1)));
    verify();
    return {registry,verify};
  }catch{throw refused();}
}
