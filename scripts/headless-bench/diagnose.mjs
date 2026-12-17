import { lstatSync, readFileSync, writeFileSync } from 'node:fs';

const [dir,out,round,mode] = process.argv.slice(2);
function read(file) {
  const path=dir+'/'+file;
  const stat=lstatSync(path,{throwIfNoEntry:false});
  if (!stat?.isFile() || stat.size>512) return '';
  return readFileSync(path,'utf8').trim();
}
if (mode!=='quick' && round!=='seed') {
  const raw=read('cpu-'+round+'.json');
  let observed;
  try { observed=JSON.parse(raw); } catch { observed={}; }
  const numeric=key=>Number.isSafeInteger(observed?.[key]) ? observed[key] : null;
  const quota=numeric('quota'),period=numeric('period'),version=numeric('version');
  const divisor=mode==='small' ? 16 : 4;
  const valid=[1,2].includes(version) && quota>0 && quota*divisor===period;
  const report={quota,period,version,divisor,valid};
  console.log(report);
  writeFileSync(out+'/cpu-'+round+'.json',JSON.stringify(report));
  if (!valid) process.exitCode=1;
}

const failure=read('database-'+round+'.json');
if (failure) {
  const data=JSON.parse(failure);
  if (!Array.isArray(data) || data.length!==6 || data.some(n=>!Number.isSafeInteger(n) || n< -1)) {
    throw Error('Invalid observation diagnostic');
  }
  console.log(JSON.stringify(data));
  writeFileSync(out+'/database-'+round+'.json',JSON.stringify(data));
}
