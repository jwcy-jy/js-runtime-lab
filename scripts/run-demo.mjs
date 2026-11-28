// 端到端演示：sample -> runtime -> trace -> analyzer -> policy -> report

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigFile, runTask } from '../apps/runtime-host/src/index.mjs';
import { analyze } from '../apps/trace-analyzer/src/index.mjs';
import { loadPolicy, reviewAnalysis } from '../packages/policy-engine/src/index.mjs';
import { renderReport } from '../apps/report-engine/src/index.mjs';
import { decide } from '../apps/task-router/src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const taskId = 'demo-' + Date.now();

const sample = path.join(ROOT, 'samples/authorized/read-navigator.mjs');
// quiet:false -> 打印解析后的路径提示，方便第一次跑的人确认 Node/REA 是否被找到
const cfg = await loadConfigFile(path.join(ROOT, 'config/default.json'), { quiet: false });
const route = decide(sample);
console.log('route:', route.engine, '->', route.label);

const traceDir = path.join(ROOT, 'traces', taskId);
const { status, events } = await runTask({ taskId, sample, envVersion: 'v2', cfg, traceDir });
console.log('task status:', status, 'events:', events.length);

const { analysis } = await analyze(traceDir);
const policy = await loadPolicy(path.join(ROOT, 'config/policy.json'));
const review = reviewAnalysis(analysis, policy);
console.log('recommendations:', review.decisions.map(d => d.target + '.' + d.property + '=' + d.verdict));

const report = await renderReport({ taskId, summary: { task_id: taskId, env_version: 'v2', status, total_events: events.length, duration_ms: 0, truncated: false }, analysis, outDir: path.join(ROOT, 'reports') });
console.log('report:', report);
process.exit(review.pass ? 0 : 1);
