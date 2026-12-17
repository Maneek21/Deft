import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

// Only the disposable worker's own cgroup v2 leaf may be tightened. Never
// accept a rounded share, raise a lower limit or change a parent controller.
export function workerQuota(mode,id,membership,read,write) {
  const target={small:'12500 200000',large:'50000 200000'}[mode];
  const group=membership.trim().slice(3);
  if (!target || !/^[a-f0-9]{64}$/.test(id) || !membership.startsWith('0::') ||
      !['/system.slice/docker-'+id+'.scope','/docker/'+id].includes(group)) {
    throw Error('Worker identity');
  }
  const file='/sys/fs/cgroup'+group+'/cpu.max';
  const parents=['/sys/fs/cgroup'+group.slice(0,group.lastIndexOf('/'))+'/cpu.max','/sys/fs/cgroup/cpu.max'];
  function checkParents() {
    for (const path of parents) {
      let value;
      try { value=read(path).trim(); }
      catch (error) {
        // The root of a unified hierarchy normally has no cpu.max.
        if (error.code==='ENOENT' && path==='/sys/fs/cgroup/cpu.max') continue;
        throw error;
      }
      const [quota,period,extra]=value.split(/\s+/);
      if (extra!==undefined || !Number.isSafeInteger(Number(period)) || Number(period)<=0 ||
          (quota!=='max' && (!Number.isSafeInteger(Number(quota)) ||
            Number(quota)*(mode==='small'?16:4)<Number(period)))) throw Error('Restrictive parent CPU limit');
    }
  }
  checkParents();
  if (mode==='small' && read(file).trim()==='14000 200000') write(file,target);
  const verify=()=>{
    checkParents();
    if (read(file).trim()!==target) throw Error('Worker CPU limit');
  };
  verify();
  return verify;
}

export function provision(mode,cidfile) {
  const read=file=>readFileSync(file,'utf8');
  const id=read(cidfile).trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Worker ID');
  const [actual,pid,privileged]=execFileSync('docker',['inspect','--type','container','--format',
    '{{.Id}} {{.State.Pid}} {{.HostConfig.Privileged}}',id],{encoding:'utf8',timeout:10000}).trim().split(' ');
  if (actual!==id || !/^[1-9][0-9]*$/.test(pid) || privileged!=='false') throw Error('Worker state');
  const membership=read('/proc/'+pid+'/cgroup');
  return workerQuota(mode,id,membership,read,(file,value)=>{
    // The host writes one fixed value. The worker has no additional privileges.
    execFileSync('sudo',['-n','/usr/bin/tee',file],{input:value+'\n',stdio:['pipe','ignore','ignore'],timeout:5000});
  });
}
