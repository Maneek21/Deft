import { readFileSync } from 'node:fs';

export function quota(mode, read = path => readFileSync(path,'utf8')) {
  const divisor = {small:16,large:4}[mode];
  const observe = (version, q, p) => {
    const quota = Number(q), period = Number(p);
    const valid = Number.isSafeInteger(period) && period > 0 && Number.isSafeInteger(quota) &&
      quota > 0 && quota * divisor === period;
    return { version, quota:Number.isFinite(quota) ? quota : null,
      period:Number.isFinite(period) ? period : null, divisor, valid };
  };
  try { return observe(2,...read('/sys/fs/cgroup/cpu.max').trim().split(/\s+/)); } catch {}
  for (const controller of ['cpu','cpu,cpuacct','cpuacct,cpu']) {
    const path = '/sys/fs/cgroup/' + controller + '/cpu.cfs_';
    try { return observe(1,read(path+'quota_us'),read(path+'period_us')); } catch {}
  }
  return observe(0,null,null);
}

export function grantGroups(count) {
  return Array.from({length:count/10},(_,group)=>Array.from({length:10},(_,i)=>({
    store:'records_'+i, name:'parcel_catalog_'+(10*group+i),
  })));
}
