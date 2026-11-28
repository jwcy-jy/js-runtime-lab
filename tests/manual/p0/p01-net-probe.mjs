import { runTask, loadConfigFile } from '../../../apps/runtime-host/src/index.mjs';
import fs from 'node:fs';
const cfg = await loadConfigFile('./config/default.json');
cfg.runtime.maxRuntimeMs = 20000; cfg.runtime.maxConcurrency = 1;
const r = await runTask({ taskId: 'net', sample: './samples/authorized/net-probe.mjs', envVersion: 'v2', cfg, traceDir: './traces/p01-net' });
const res = JSON.parse(fs.readFileSync('./traces/p01-net/result.json','utf8'));
console.log('NET status=' + r.status + ' exit=' + r.exit_code);
try { console.log('NET result=' + JSON.stringify(JSON.parse(res.stdout).result)); } catch { console.log('NET raw=' + String(res.stdout).slice(0,200)); }