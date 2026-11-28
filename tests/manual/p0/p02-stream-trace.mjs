import { runTask, loadConfigFile } from '../../../apps/runtime-host/src/index.mjs';
import fs from 'node:fs';
const cfg = await loadConfigFile('./config/default.json');
cfg.runtime.maxRuntimeMs = 2500;
cfg.runtime.maxConcurrency = 1;
const r = await runTask({ taskId: 'stream', sample: './samples/authorized/stream-then-hang.mjs', envVersion: 'v2', cfg, traceDir: './traces/p02-stream' });
const s = JSON.parse(fs.readFileSync('./traces/p02-stream/summary.json','utf8'));
const ev = fs.readFileSync('./traces/p02-stream/events.jsonl','utf8').trim().split('\n').filter(Boolean);
console.log('STREAM: status=' + r.status + ' timed_out=' + s.timed_out + ' events_kept=' + ev.length + ' total_events=' + s.total_events);