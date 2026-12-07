// 单样本运行器：跑任意一个样本，打印状态与 trace 事件数，可选生成报告。
//
// 用法：
//   node scripts/run-one.mjs samples/authorized/sleep.mjs
//   node scripts/run-one.mjs samples/authorized/probe-perm.mjs --env=v1
//   node scripts/run-one.mjs samples/authorized/net-probe.mjs --report
//
// 退出码（四态）：
//   0  任务 completed 且策略审核通过
//   0  沙箱不可用但显式 JLR_ALLOW_DEGRADED=1 —— 降级路径正确，不是跑通
//   3  失败原因与 samples/authorized/expectations.json 的机制谓词逐条对上 —— 预期拒绝
//   1  其余一切：任务失败 / 超时 / 取消 / 策略审核不通过
//   2  用法错误，含 expectations.json 自身不合规（那时谁都没被验证，不能说通过）
//
// 为什么单列 3：预期拒绝与真失败在退出码上必须不同，否则"这个样本本来就会失败"
// 就成了任何红都能塞进去的抽屉。判据不是样本文件名，是 expectations.json 里那组
// 读 status 以外字段的谓词（见 apps/trace-analyzer/src/expectations.mjs）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigFile, runTask } from '../apps/runtime-host/src/index.mjs';
import { analyze } from '../apps/trace-analyzer/src/index.mjs';
import { loadPolicy, reviewOutcome } from '../packages/policy-engine/src/index.mjs';
import { renderReport } from '../apps/report-engine/src/index.mjs';
import { decide } from '../apps/task-router/src/index.mjs';
import { resolveSample } from './lib/sample-path.mjs';
import { sweepStaleStaging } from '../apps/runtime-host/src/trace-dir.mjs';
import {
  buildView,
  evaluate,
  expectationFor,
  parseExpectations,
  validateExpectations,
} from '../apps/trace-analyzer/src/expectations.mjs';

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

// 边界在 scripts/lib/sample-path.mjs：样本必须是 samples/ 下的真实路径。
// 越界与不存在都归 2（用法错误），因为它们都不是"样本跑失败了"。
let sample;
try {
  sample = resolveSample(ROOT, positional[0]);
} catch (e) {
  console.error(TAG + ' ' + e.message);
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

// 上次被 kill 掉的那次可能留下 <trace>.partial。留着不会被人读错（名字不同），
// 但会一直堆着 —— 这里清掉一分钟以前的，正在并发跑的（p01 的 4 路）不受影响。
const swept = await sweepStaleStaging(path.join(ROOT, 'traces'));
if (swept.length) console.log(TAG + ' swept         : ' + swept.length + ' stale .partial dir(s)');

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

// 预期失败的判据。声明文件缺失时不是"没有预期"，而是"没人在管预期"，
// 所以这里把缺失也当成不合规，而不是静默按空表继续。
const expectationsPath = path.join(ROOT, 'samples/authorized/expectations.json');
let expTable = { samples: {} };
if (!fs.existsSync(expectationsPath)) {
  console.error(TAG + ' expectations: missing ' + path.relative(ROOT, expectationsPath));
  console.error(TAG + ' 没有声明文件就无法区分"预期拒绝"与"真失败"，不会给这个样本下结论。');
  process.exit(2);
}
expTable = parseExpectations(fs.readFileSync(expectationsPath, 'utf8'));
const expProblems = validateExpectations(expTable);
if (expProblems.length) {
  console.error(TAG + ' expectations: ' + expProblems.length + ' problem(s), refusing to judge this run');
  for (const prob of expProblems) console.error(TAG + '   ' + prob);
  process.exit(2);
}

let resultDoc = null;
try { resultDoc = JSON.parse(fs.readFileSync(path.join(traceDir, 'result.json'), 'utf8')); } catch { resultDoc = null; }
const view = buildView({ summary: analyzedSummary, result: resultDoc, events });
const expectation = expectationFor(expTable, sample);
const verdict = evaluate(expectation, view);
const sandboxUnavailable = sandbox === 'unavailable';
const allowDegraded = process.env.JLR_ALLOW_DEGRADED === '1';
// 沙箱不在时，谓词读到的 sandbox 字段是 'unavailable'、exit_code 是 null、
// 事件数是 0 —— 每一个谓词都会"没对上"。那不是声明失效，是这次根本没测。
// 单独一态，别让它冒充 unexpected_failure，也别让它冒充通过。
const notMeasurable = sandboxUnavailable && verdict.declared === true;
if (notMeasurable) {
  // 先于结论行打印：读取者第一眼要看到的是"这次没测成"，而不是一串 outcome。
  console.log(TAG + ' expectation   : not_measurable (no sandbox here: the predicates could not be tested)');
} else {
  console.log(TAG + ' expectation   : ' + verdict.outcome + (verdict.declared ? '' : ' (no declaration for this sample)'));
}

const ok = status === 'completed' && review.pass;
const degraded = !ok && sandboxUnavailable && allowDegraded;
// 一条声明说这个样本会失败，它却跑通了：那是声明过期，不是好消息。
const staleDeclaration = verdict.outcome === 'unexpected_pass';
// 一条声明没能复现：这就是真失败，逐条把没对上的谓词打出来，别让人去猜。
const disconfirmed = verdict.declared && verdict.outcome === 'unexpected_failure' && !sandboxUnavailable;

if (disconfirmed) {
  console.error(TAG + ' declared expected failure did NOT reproduce: ' + verdict.why);
  for (const f of verdict.failures) {
    console.error(TAG + '   predicate not met: ' + f.path + ' ' + f.op + ' ' + JSON.stringify(f.expected)
      + ' -- actual ' + JSON.stringify(f.actual) + (f.reason ? ' (' + f.reason + ')' : ''));
  }
  console.error(TAG + '   disconfirmed by: ' + verdict.disconfirmed_by);
  console.error(TAG + '   this counts as a real failure until the declaration is corrected.');
}
if (staleDeclaration) {
  console.error(TAG + ' declared an expected failure, but the task completed: the declaration is stale.');
  console.error(TAG + '   why declared: ' + verdict.why);
  console.error(TAG + '   fix samples/authorized/expectations.json -- a passing sample must not stay on the list.');
}

// 没测成的时候不要再说"not green"：两句话互相抵消，读的人只会记住前一句。
if (!ok && !notMeasurable) {
  const reason = sandboxUnavailable
    ? 'sandbox_unavailable'
    : (status !== 'completed' ? 'task_status_' + status : 'policy_review_failed');
  const detail = sandboxUnavailable
    ? (summary && summary.sandbox_read_error ? summary.sandbox_read_error : 'no sandbox diagnostic')
    : ('status=' + status + ' sandbox=' + sandbox + ' exit_code=' + exit_code);
  const label = verdict.outcome === 'expected_failure' ? 'expected failure' : 'not green';
  console.error(TAG + ' ' + label + ': ' + reason + ' -- ' + String(detail).split(/\r?\n/)[0]);
  if (degraded) console.error(TAG + ' JLR_ALLOW_DEGRADED=1: counting this as a pass of the degraded path (not of the sandbox itself).');
}

if (notMeasurable) {
  const why = summary && summary.sandbox_read_error ? summary.sandbox_read_error : 'no sandbox diagnostic';
  console.error(TAG + ' not measurable : sandbox unavailable -- ' + String(why).split(/\r?\n/)[0]);
  console.error(TAG + '   这次既不算通过也不算失败：换个有沙箱的平台跑，或用 --traces 复现已有 trace。');
  process.exit(4);
}

if (verdict.outcome === 'expected_failure') {
  console.error(TAG + ' mechanism     : ' + verdict.why);
  console.error(TAG + ' disconfirmed by: ' + verdict.disconfirmed_by);
  process.exit(3);
}

process.exit((ok || degraded) && !staleDeclaration ? 0 : 1);
