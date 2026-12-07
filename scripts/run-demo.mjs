// 端到端演示：sample -> runtime -> trace -> analyzer -> policy -> report
//
// 退出码语义（三态，别只盯策略审核）：
//   0  任务真的跑完（status === 'completed'）且策略审核通过
//   0  沙箱不可用，但显式设置了 JLR_ALLOW_DEGRADED=1 —— 这是「降级路径正确」而非「跑通」
//   1  其余一切：任务失败 / 超时 / 取消 / 策略审核不通过
// 之所以要三态：旧版本只看 review.pass，沙箱挂了也会 exit 0，CI 等于绿灯谎言。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigFile, runTask } from '../apps/runtime-host/src/index.mjs';
import { analyze } from '../apps/trace-analyzer/src/index.mjs';
import { loadPolicy, reviewOutcome } from '../packages/policy-engine/src/index.mjs';
import { renderReport } from '../apps/report-engine/src/index.mjs';
import { decide } from '../apps/task-router/src/index.mjs';
import { sweepStaleStaging } from '../apps/runtime-host/src/trace-dir.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const taskId = 'demo-' + Date.now();

const TAG = '[js-runtime-lab]';

const sample = path.join(ROOT, 'samples/authorized/read-navigator.mjs');
// quiet:false -> 打印解析后的路径提示，方便第一次跑的人确认 Node/REA 是否被找到
const cfg = await loadConfigFile(path.join(ROOT, 'config/default.json'), { quiet: false });
const route = decide(sample);
console.log('route:', route.engine, '->', route.label);

await sweepStaleStaging(path.join(ROOT, 'traces'));
const traceDir = path.join(ROOT, 'traces', taskId);
const { status, events, sandbox, exit_code, summary } = await runTask({ taskId, sample, envVersion: 'v2', cfg, traceDir });
console.log('task status:', status, 'events:', events.length, 'sandbox:', sandbox, 'exit_code:', exit_code);

const { summary: analyzedSummary, analysis } = await analyze(traceDir);
const policy = await loadPolicy(path.join(ROOT, 'config/policy.json'));
const review = reviewOutcome(analysis, policy);
console.log('recommendations:', review.decisions.map(d => d.target + '.' + d.property + '=' + d.verdict));

// 以前这里手搓了一份 summary 字面量，duration_ms 直接写 0、truncated 直接写 false ——
// 报告里的两个数字从来没跟真实运行对过。现在用刚写盘、并已过 schema 的那一份。
// review 一起传进去：报告要能逐条写清「谁在拦」，否则读者会把 deny 当成执行器。
const report = await renderReport({ taskId, summary: analyzedSummary, analysis, review, outDir: path.join(ROOT, 'reports') });
console.log('report:', report);

// ---- 退出码判定（三态）----
const sandboxUnavailable = sandbox === 'unavailable';
const allowDegraded = process.env.JLR_ALLOW_DEGRADED === '1';
const ok = status === 'completed' && review.pass;
const degraded = !ok && sandboxUnavailable && allowDegraded;

if (!ok) {
  const reason = sandboxUnavailable
    ? 'sandbox_unavailable'
    : (status !== 'completed' ? 'task_status_' + status : 'policy_review_failed');
  const detail = sandboxUnavailable
    ? (summary && summary.sandbox_read_error ? summary.sandbox_read_error : 'no sandbox diagnostic')
    : ('status=' + status + ' sandbox=' + sandbox + ' exit_code=' + exit_code);
  console.error(TAG + ' demo not green: ' + reason + ' -- ' + String(detail).split(/\r?\n/)[0]);
  if (degraded) {
    console.error(TAG + ' JLR_ALLOW_DEGRADED=1: sandbox is unavailable here, counting this as a pass of the degraded path (not of the sandbox itself).');
  }
}

process.exit(ok || degraded ? 0 : 1);
