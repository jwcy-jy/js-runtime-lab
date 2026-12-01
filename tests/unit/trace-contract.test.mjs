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
import { missingApisFromEvents } from '../../apps/runtime-host/src/index.mjs';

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

test('端到端：真跑一个样本，summary.json 与 result.json 都过 schema，missing_apis 与 events 一致', async (t) => {
  const { runTask } = await import('../../apps/runtime-host/src/index.mjs');
  const { probeSandbox } = await import('../../apps/runtime-host/src/sandbox/runner.mjs');
  if (!(await probeSandbox())) { t.skip('sandbox unavailable on this machine'); return; }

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
  } finally {
    await rm(traceDir, { recursive: true, force: true });
  }
});
