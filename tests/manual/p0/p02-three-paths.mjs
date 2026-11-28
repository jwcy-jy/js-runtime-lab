import { runTask, loadConfigFile } from '../../../apps/runtime-host/src/index.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve everything from this file so the probe runs from any directory.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');

const cfg = await loadConfigFile(path.join(ROOT, 'config/default.json'));
cfg.runtime.maxRuntimeMs = 6000;
cfg.runtime.allowChildProcess = true;

async function one(caseName, opts) {
  const traceDir = path.join(ROOT, 'traces/p02-' + caseName);
  fs.mkdirSync(traceDir, { recursive: true });
  for (const pre of ['pid','pidc']) for (const t of ['B','C','D']) { try { fs.unlinkSync(traceDir + '/' + pre + '.' + t); } catch {} }
  const t0 = Date.now();
  const r = await runTask({ taskId: caseName + '-' + Date.now(), sample: opts.sample, envVersion: 'v2', cfg, traceDir, cancelFile: opts.cancelFile });
  const wall = Date.now() - t0;
  let pids = [];
  for (const pre of ['pid','pidc']) for (const t of ['B','C','D']) {
    try { pids.push(pre + t + '=' + fs.readFileSync(traceDir + '/' + pre + '.' + t, 'utf8').trim()); } catch {}
  }
  console.log(caseName + ': status=' + r.status + ' sandbox=' + r.sandbox + ' job=' + r.summary.job_assigned +
    ' timed_out=' + r.summary.timed_out + ' cancelled=' + r.summary.cancelled + ' exit=' + r.exit_code + ' wall=' + wall + 'ms');
  console.log(caseName + ': PIDS ' + (pids.join(' ') || 'NONE'));
}

const which = process.argv[2] || 'ALL';
if (which === 'ALL' || which === 'TA') await one('TA', { sample: './samples/authorized/process-tree.mjs' });
if (which === 'ALL' || which === 'TB') {
  const cancelFile = path.join(ROOT, 'traces/p02-TB.cancel');
  try { fs.unlinkSync(cancelFile); } catch {}
  setTimeout(() => { try { fs.writeFileSync(cancelFile, 'cancel'); } catch (e) { console.log('cancelWriteErr ' + e.message) } }, 3500);
  await one('TB', { sample: './samples/authorized/process-tree.mjs', cancelFile });
}
if (which === 'ALL' || which === 'TC') await one('TC', { sample: './samples/authorized/crash-tree.mjs' });