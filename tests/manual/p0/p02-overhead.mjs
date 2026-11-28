import { runTask, loadConfigFile } from '../../../apps/runtime-host/src/index.mjs';
const cfg = await loadConfigFile('./config/default.json');
cfg.runtime.maxConcurrency = 1;
cfg.runtime.maxRuntimeMs = 10000;
const rows = [];
for (let i = 0; i < 3; i++) {
  const t0 = Date.now();
  const r = await runTask({ taskId: 'ovh-' + i, sample: './samples/authorized/sleep.mjs', envVersion: 'v2', cfg, traceDir: './traces/ovh' });
  rows.push({ i, status: r.status, wall_ms: Date.now() - t0, sample_work_ms: 1200 });
}
console.log('OVERHEAD ' + JSON.stringify(rows));