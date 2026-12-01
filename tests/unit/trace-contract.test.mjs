// B6 + D2 的回归护栏。
//
// 这两组断言存在的理由都来自同一个失败模式：数据自己不合规，下游各自兜空，
// 最后读起来像"样本没问题"。
//   - B6：TraceSummarySchema / TaskResultSchema 曾经是 parse(x){return x;} 空壳。
//   - D2：missing_apis 是"照着补环境"的输入，顺序一变，两次运行的 diff 全是噪声。

import { test } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  TraceSummarySchema,
  TaskResultSchema,
  summaryProblems,
} from '../../packages/trace-schema/src/index.mjs';
import { missingApisFromEvents, callerBreakdown } from '../../apps/runtime-host/src/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** 一份合规的 summary：字段与 apps/runtime-host/src/index.mjs 的 summary 字面量一致。 */
function validSummary(over) {
  return Object.assign({
    task_id: 'unit-1',
    env_version: 'v2',
    started_at: 1,
    finished_at: 2,
    duration_ms: 1,
    exit_code: 0,
    status: 'completed',
    sandbox: 'job-object',
    job_assigned: true,
    pid: 1234,
    timed_out: false,
    cancelled: false,
    total_events: 2,
    truncated: false,
    oversize_events: 0,
    missing_apis: ['navigator.platform'],
    exceptions: [],
    sandbox_read_error: '',
    net: null,
    net_requests: 0,
    spawn: null,
    spawn_spawned: 0,
    spawn_denied: 0,
  }, over || {});
}

function validResult(over) {
  return Object.assign({
    task_id: 'unit-1',
    status: 'completed',
    sandbox: 'job-object',
    job_assigned: true,
    exit_code: 0,
    timed_out: false,
    cancelled: false,
    stdout: '{}',
    stderr: '',
    truncated: false,
    summary_path: 'C:/traces/unit-1/summary.json',
    events_path: 'C:/traces/unit-1/events.jsonl',
    error: null,
    net: null,
    spawn: null,
  }, over || {});
}

test('summary schema: 合规的 summary 通过', () => {
  assert.doesNotThrow(() => TraceSummarySchema.parse(validSummary()));
  assert.deepEqual(summaryProblems(validSummary()), []);
});

test('summary schema: 未知 status 被拒（不是"多一个枚举值"，是报告会把失败读成完成）', () => {
  assert.throws(() => TraceSummarySchema.parse(validSummary({ status: 'ok' })), /status/);
  assert.throws(() => TraceSummarySchema.parse(validSummary({ status: undefined })), /status/);
});

test('summary schema: missing_apis 不是字符串数组被拒', () => {
  assert.throws(() => TraceSummarySchema.parse(validSummary({ missing_apis: undefined })), /missing_apis/);
  assert.throws(() => TraceSummarySchema.parse(validSummary({ missing_apis: 'navigator.platform' })), /missing_apis/);
  assert.throws(() => TraceSummarySchema.parse(validSummary({ missing_apis: [1, 2] })), /missing_apis/);
});

test('summary schema: missing_apis 允许任意顺序、但拒绝重复项', () => {
  // 顺序是"谁先被读"，不是字典序 —— 这两个值就不是升序，必须放行。
  assert.doesNotThrow(() => TraceSummarySchema.parse(validSummary({ missing_apis: ['window.a', 'navigator.platform'] })));
  assert.throws(
    () => TraceSummarySchema.parse(validSummary({ missing_apis: ['window.a', 'window.a'] })),
    /duplicates/,
  );
});

test('summary schema: 布尔字段写成字符串被拒（"false" 在 if 里是真值）', () => {
  assert.throws(() => TraceSummarySchema.parse(validSummary({ truncated: 'false' })), /truncated/);
  assert.throws(() => TraceSummarySchema.parse(validSummary({ total_events: -1 })), /total_events/);
  assert.throws(() => TraceSummarySchema.parse(validSummary({ duration_ms: '12' })), /duration_ms/);
});

test('summaryProblems: 不抛，把问题写成可读清单', () => {
  const problems = summaryProblems({ task_id: 'x' });
  assert.equal(problems.length > 0, true);
  assert.match(problems.join('\n'), /summary\./);
});

test('result schema: 缺 summary_path 被拒（证据链断掉比字段少更严重）', () => {
  assert.doesNotThrow(() => TaskResultSchema.parse(validResult()));
  assert.throws(() => TaskResultSchema.parse(validResult({ summary_path: '' })), /summary_path/);
  assert.throws(() => TaskResultSchema.parse(validResult({ events_path: undefined })), /events_path/);
  // exit_code 允许 null：进程被信号杀掉时没有退出码，这不是缺陷。
  assert.doesNotThrow(() => TaskResultSchema.parse(validResult({ exit_code: null })));
  assert.throws(() => TaskResultSchema.parse(validResult({ exit_code: '0' })), /exit_code/);
});

test('missingApisFromEvents: 同一份 events 两次调用逐字节相等，且保持首次读取顺序', () => {
  const events = [
    { target: 'navigator', property: 'platform', status: 'missing' },
    { target: 'window', property: 'a', status: 'observed' },
    { target: 'navigator', property: 'onLine', status: 'missing' },
    { target: 'navigator', property: 'platform', status: 'missing' },
  ];
  const first = missingApisFromEvents(events);
  assert.deepEqual(first, ['navigator.platform', 'navigator.onLine']);
  assert.deepEqual(missingApisFromEvents(events), first);
  // 顺序不是字典序 —— 这是"谁先被读"的顺序，恰是补环境时要照着走的顺序。
  assert.notDeepEqual(first, first.slice().sort());
  assert.deepEqual(missingApisFromEvents([]), []);
  assert.deepEqual(missingApisFromEvents(undefined), []);
});

test('summary schema: callers 必须是真分布，不能是 {} 或半截统计', () => {
  // {} 看起来像"确认过、没有来源"，比缺字段更糟：缺字段还能被判出来。
  assert.doesNotThrow(() => TraceSummarySchema.parse(validSummary({ callers: { 'sample.mjs@run': 2 } })));
  assert.doesNotThrow(() => TraceSummarySchema.parse(validSummary({ callers: {} })));
  assert.doesNotThrow(() => TraceSummarySchema.parse(validSummary({ callers: undefined })));
  assert.throws(() => TraceSummarySchema.parse(validSummary({ callers: ['a'] })), /callers must be an object/);
  assert.throws(() => TraceSummarySchema.parse(validSummary({ callers: { 'a.mjs': '2' } })), /non-negative integer/);
  assert.throws(() => TraceSummarySchema.parse(validSummary({ callers: { '': 1 } })), /empty key/);
  // 归属总数比事件数还多，说明两个数不是同一次统计出来的。
  assert.throws(
    () => TraceSummarySchema.parse(validSummary({ total_events: 1, callers: { 'a.mjs': 2 } })),
    /accounts for 2 events but total_events is 1/,
  );
});

test('callerBreakdown: 按来源计数，没有 caller 的事件归到 <none> 而不是丢掉', () => {
  const events = [
    { target: 'navigator', property: 'userAgent', caller: 'sample.mjs@run' },
    { target: 'navigator', property: 'userAgent', caller: 'sample.mjs@run' },
    { target: 'performance', property: 'markResourceTiming', caller: 'undici@lib/web/fetch/index.js' },
    { target: 'window', property: 'fetch' },
  ];
  assert.deepEqual(callerBreakdown(events), {
    'sample.mjs@run': 2,
    'undici@lib/web/fetch/index.js': 1,
    '<none>': 1,
  });
  assert.deepEqual(callerBreakdown([]), {});
  assert.deepEqual(callerBreakdown(undefined), {});
});

test('端到端：真跑一个样本，summary.json 与 result.json 都过 schema，missing_apis 与 events 一致', async (t) => {
  const { runTask } = await import('../../apps/runtime-host/src/index.mjs');
  const { probeSandbox } = await import('../../apps/runtime-host/src/sandbox/runner.mjs');
  // probeSandbox() 从来不返回布尔值，它返回 { available, reason }。
  // 用真值判断会让这条测试在非 Windows 上照跑：拿到 0 个事件，再在下面断言失败。
  // CI 的 ubuntu 两格就是这么红的（run 46576892187 / 46578042257）。
  const sandbox = await probeSandbox();
  assert.equal(typeof sandbox.available, 'boolean', 'probeSandbox must return { available: boolean }');
  if (!sandbox.available) { t.skip('sandbox unavailable here: ' + sandbox.reason); return; }

  const cfg = JSON.parse(await readFile(path.join(ROOT, 'config/default.json'), 'utf8'));
  const sample = path.join(ROOT, 'samples/authorized/read-navigator.mjs');
  const traceDir = await mkdtemp(path.join(tmpdir(), 'jrl-contract-'));
  try {
    const r = await runTask({ taskId: 'unit-contract', sample, envVersion: 'v2', cfg, traceDir });
    const summaryOnDisk = JSON.parse(await readFile(path.join(traceDir, 'summary.json'), 'utf8'));
    const resultOnDisk = JSON.parse(await readFile(path.join(traceDir, 'result.json'), 'utf8'));

    assert.doesNotThrow(() => TraceSummarySchema.parse(summaryOnDisk), 'runtime-host 写出的 summary 必须自洽');
    assert.doesNotThrow(() => TaskResultSchema.parse(resultOnDisk), 'runtime-host 写出的 result 必须自洽');

    // 这是 D2 的实质断言：写进 summary 的那份清单，必须等于从落盘 events 重算的结果。
    assert.deepEqual(summaryOnDisk.missing_apis, missingApisFromEvents(r.events));
    assert.equal(summaryOnDisk.total_events, r.events.length);

    // D1：每条事件都要能说出是谁读的。没有归属的 trace 只能靠猜，
    // v1.4.1 把 undici 读的 markResourceTiming 当成样本依赖就是猜错的结果。
    assert.equal(typeof summaryOnDisk.callers, 'object');
    assert.deepEqual(summaryOnDisk.callers, callerBreakdown(r.events));
    for (const e of r.events) {
      assert.equal(typeof e.caller, 'string');
      assert.ok(e.caller.length > 0, 'event ' + e.event_id + ' has an empty caller');
    }
    // 样本自己的读必须归到样本文件，不能全算在垫片头上。
    const sampleReads = r.events.filter((e) => e.target === 'navigator' && e.property === 'userAgent');
    assert.ok(sampleReads.length >= 1);
    assert.ok(
      sampleReads.every((e) => e.caller.startsWith('read-navigator.mjs')),
      'sample reads attributed to: ' + sampleReads.map((e) => e.caller).join(', '),
    );
  } finally {
    await rm(traceDir, { recursive: true, force: true });
  }
});
