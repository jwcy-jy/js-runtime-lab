import { runTask, loadConfigFile } from '../../../apps/runtime-host/src/index.mjs';
import fs from 'node:fs';
import path from 'node:path';
const base = await loadConfigFile('./config/default.json');

function mk(over) { const c = JSON.parse(JSON.stringify(base)); Object.assign(c.runtime, over); return c; }

// 1) 内存上限
const mcfg = mk({ maxRuntimeMs: 20000, allowChildProcess: false });
mcfg.runtime.maxMemoryMb = 96; mcfg.runtime.maxConcurrency = 1;
let t0 = Date.now();
let r = await runTask({ taskId: 'mem-96', sample: './samples/authorized/mem-pressure.mjs', envVersion: 'v2', cfg: mcfg, traceDir: './traces/p02-mem' });
const memRes = JSON.parse(fs.readFileSync('./traces/p02-mem/result.json','utf8'));
let memOut = null; try { memOut = JSON.parse(memRes.stdout).result; } catch {}
console.log('MEM96: status=' + r.status + ' exit=' + r.exit_code + ' wall=' + (Date.now()-t0) + 'ms');
console.log('MEM96: result=' + JSON.stringify(memOut));
console.log('MEM96: stderr=' + String(r.stderr||'').slice(0,300).replace(/\n/g,' | '));

// 对照：不限内存
const mcfg2 = mk({ maxRuntimeMs: 20000 }); mcfg2.runtime.maxMemoryMb = 0; mcfg2.runtime.maxConcurrency = 1;
t0 = Date.now();
r = await runTask({ taskId: 'mem-none', sample: './samples/authorized/mem-pressure.mjs', envVersion: 'v2', cfg: mcfg2, traceDir: './traces/p02-mem-none' });
const memRes2 = JSON.parse(fs.readFileSync('./traces/p02-mem-none/result.json','utf8'));
let memOut2 = null; try { memOut2 = JSON.parse(memRes2.stdout).result; } catch {}
console.log('MEMNONE: status=' + r.status + ' exit=' + r.exit_code + ' wall=' + (Date.now()-t0) + 'ms peakMb=' + (memOut2 ? memOut2.peakMb : 'n/a'));

// 2) 活跃进程数上限
const pcfg = mk({ maxRuntimeMs: 25000, allowChildProcess: true, maxMemoryMb: 0, maxProcesses: 4 });
pcfg.runtime.maxConcurrency = 1;
r = await runTask({ taskId: 'proc-4', sample: './samples/authorized/spawn-bomb.mjs', envVersion: 'v2', cfg: pcfg, traceDir: './traces/p02-proc' });
const procRes = JSON.parse(fs.readFileSync('./traces/p02-proc/result.json','utf8'));
let procOut = null; try { procOut = JSON.parse(procRes.stdout).result; } catch {}
console.log('PROC4: status=' + r.status + ' exit=' + r.exit_code);
if (procOut) { for (const e of procOut.log) console.log('PROC4: i=' + e.i + ' pid=' + e.pid + ' alive=' + e.alive + ' err=' + (e.error || 'none')); console.log('PROC4: alive_count=' + procOut.alive_count + ' / 8 attempted, parent holds 1 slot'); }
else console.log('PROC4: stderr=' + String(r.stderr||'').slice(0,300));