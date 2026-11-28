import { runTask, loadConfigFile } from '../../../apps/runtime-host/src/index.mjs';
import fs from 'node:fs';
const cfg = await loadConfigFile('./config/default.json');
cfg.runtime.maxRuntimeMs = 15000; cfg.runtime.maxConcurrency = 1;
const r = await runTask({ taskId: 'edge', sample: './samples/authorized/edge-probe.mjs', envVersion: 'v2', cfg, traceDir: './traces/p02-edge' });
const res = JSON.parse(fs.readFileSync('./traces/p02-edge/result.json','utf8'));
console.log('EDGE status=' + r.status + ' exit=' + r.exit_code);
try { console.log('EDGE result=' + JSON.stringify(JSON.parse(res.stdout).result)); } catch { console.log('EDGE raw=' + String(res.stdout).slice(0,300)); }