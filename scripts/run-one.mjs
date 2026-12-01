// 单样本运行器：跑任意一个样本，打印状态与 trace 事件数，可选生成报告。
//
// 用法：
//   node scripts/run-one.mjs samples/authorized/sleep.mjs
//   node scripts/run-one.mjs samples/authorized/probe-perm.mjs --env=v1
//   node scripts/run-one.mjs samples/authorized/net-probe.mjs --report
//
// 退出码与 run-demo.mjs 一致（三态）：
//   0  任务 completed 且策略审核通过
//   0  沙箱不可用但显式 JLR_ALLOW_DEGRADED=1 —— 降级路径正确，不是跑通
//   1  其余一切：任务失败 / 超时 / 取消 / 策略审核不通过 / 用法错误

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigFile, runTask } from '../apps/runtime-host/src/index.mjs';
import { analyze } from '../apps/trace-analyzer/src/index.mjs';
import { loadPolicy, reviewOutcome } from '../packages/policy-engine/src/index.mjs';
import { renderReport } from '../apps/report-engine/src/index.mjs';
import { decide } from '../apps/task-router/src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TAG = '[js-runtime-lab]';

function argOf(name, fallback) {
  const hit = process.argv.find((a) => a === '--' + name || a.startsWith('--' + name + '='));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  if (eq === -1) return true;
  return hit.slice(eq + 1);
}

const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!positional.length) {
  console.error(TAG + ' usage: node scripts/run-one.mjs <sample.mjs> [--env=v1|v2|v3] [--report] [--quiet]');
  process.exit(2);
}

const sample = path.resolve(ROOT, positional[0]);
if (!fs.existsSync(sample)) {
  console.error(TAG + ' sample not found: ' + sample);
  process.exit(2);
}

const envVersion = String(argOf('env', 'v2'));
if (!['v1', 'v2', 'v3'].includes(envVersion)) {
  console.error(TAG + ' unknown --env=' + envVersion + ' (expected v1 | v2 | v3)');
  process.exit(2);
}
const wantReport = argOf('report', false) !== false;
const quiet = argOf('quiet', false) !== false;

const cfg = await loadConfigFile(path.join(ROOT, 'config/default.json'), { quiet });
const route = decide(sample);
console.log(TAG + ' sample        : ' + path.relative(ROOT, sample));
console.log(TAG + ' route         : ' + route.engine + ' -> ' + route.label);
console.log(TAG + ' env version   : ' + envVersion);

const taskId = 'one-' + path.basename(sample, path.extname(sample)) + '-' + Date.now();
const traceDir = path.join(ROOT, 'traces', taskId);
const { status, events, sandbox, exit_code, summary } = await runTask({ taskId, sample, envVersion, cfg, traceDir });
console.log(TAG + ' task status   : ' + status);
console.log(TAG + ' events        : ' + events.length);
console.log(TAG + ' sandbox       : ' + sandbox);
console.log(TAG + ' exit_code     : ' + exit_code);
console.log(TAG + ' trace dir     : ' + path.relative(ROOT, traceDir));

// 报告要拿 analyze 回传的 summary：手搓一个字面量（duration_ms 恒 0、
// 没有 caller 分布）会把「我没统计」渲染成「统计结果是 0」。
const { summary: analyzedSummary, analysis } = await analyze(traceDir);
const policy = await loadPolicy(path.join(ROOT, 'config/policy.json'));
const review = reviewOutcome(analysis, policy);
console.log(TAG + ' recommendations: ' + JSON.stringify(review.decisions.map((d) => d.target + '.' + d.property + '=' + d.verdict)));

if (wantReport) {
  const report = await renderReport({
    taskId,
    summary: analyzedSummary,
    analysis,
    review,
    outDir: path.join(ROOT, 'reports'),
  });
  console.log(TAG + ' report        : ' + report);
}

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
  console.error(TAG + ' not green: ' + reason + ' -- ' + String(detail).split(/\r?\n/)[0]);
  if (degraded) console.error(TAG + ' JLR_ALLOW_DEGRADED=1: counting this as a pass of the degraded path (not of the sandbox itself).');
}

process.exit(ok || degraded ? 0 : 1);
