// 报告引擎的回归测试：三格沙箱字段与执行归属标注必须真的出现在落盘的 .md 里。
//
// 为什么现在才补：在此之前 tests/ 里 grep renderReport 是零命中 —— 报告格式从来没被测过，
// 所以 B3（沙箱三格没渲染）能一直挂着而没人发现。只改代码不加断言，等于再犯一次。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renderReport } from '../../apps/report-engine/src/index.mjs';
import { enforcementFor, enforcementLabel } from '../../packages/policy-engine/src/enforcement.mjs';

function baseSummary(over) {
  return Object.assign({
    task_id: 't1',
    status: 'completed',
    env_version: 'v2',
    total_events: 3,
    duration_ms: 12,
    truncated: false,
    sandbox: 'job-object',
    job_assigned: true,
    oversize_events: 0,
    callers: {},
  }, over || {});
}

function baseAnalysis(over) {
  return Object.assign({
    observations: ['一条观察'],
    derivations: ['一条推导'],
    inferences: ['一条推断'],
    recommendations: [
      { target: 'document', property: 'body', action: 'add_mock_property', risk: 'low', requires_validation: true, callers: ['read-navigator.mjs@Module.run'] },
    ],
  }, over || {});
}

async function render(summary, analysis, review, t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'jrl-report-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await renderReport({ taskId: 't1', summary, analysis, review, outDir: dir });
  return readFile(file, 'utf8');
}

test('概览渲染沙箱三格：sandbox / job_assigned / oversize_events', async (t) => {
  const md = await render(baseSummary({ oversize_events: 2 }), baseAnalysis(), null, t);
  assert.match(md, /- 沙箱：job-object/);
  assert.match(md, /- Job Object：已挂上/);
  assert.match(md, /- 超限事件：2 个/);
});

test('沙箱不可用时报告必须说出来，而不是留空', async (t) => {
  const md = await render(baseSummary({ sandbox: 'unavailable', job_assigned: false }), baseAnalysis(), null, t);
  assert.match(md, /沙箱：\*\*unavailable\*\*/);
  assert.match(md, /Job Object：⚠ 未挂上/);
});

test('bwrap 不是 Job Object：Linux 上不许把 job_assigned=false 读成隔离失败', async (t) => {
  // 这一条来自真实误读风险：bwrap 没有 Job Object，job_assigned 永远是 false。
  // 如果照旧渲染成「⚠ 未挂上」，一次正常的 Linux 执行会被报告说成没隔离。
  const md = await render(baseSummary({ sandbox: 'bwrap', job_assigned: false,
    isolation: { write: 'ro-bind', pid: 'namespace', net: 'namespace', memory: 'systemd-scope' } }), baseAnalysis(), null, t);
  assert.match(md, /- 沙箱：bwrap/);
  assert.doesNotMatch(md, /Job Object/, 'bwrap 跑出来的报告里不该出现 Job Object 那一行');
  assert.match(md, /隔离：写=ro-bind｜进程树=namespace｜网络=namespace｜内存=systemd-scope/);
});

test('isolation 四个面逐条渲染，钩子与缺 cgroup 各自有话说', async (t) => {
  const md = await render(baseSummary({ sandbox: 'bwrap', job_assigned: false,
    isolation: { write: 'ro-bind', pid: 'namespace', net: 'hooks-only', memory: 'unsupported' } }), baseAnalysis(), null, t);
  // 只装钩子不等于断网，内存上限没生效不等于被封顶 —— 两句都得说出来，
  // 否则报告读者会把「记录了」当成「拦住了」。
  assert.match(md, /网络=hooks-only/);
  assert.match(md, /只有观测钩子，不是内核断网/);
  assert.match(md, /内存=unsupported/);
  assert.match(md, /内存上限这次没有生效/);
});

test('没有 isolation 字段的旧 trace 写「未记录」，不许沉默', async (t) => {
  const md = await render(baseSummary(), baseAnalysis(), null, t);
  assert.match(md, /隔离：_未记录_/);
  assert.match(md, /别把它读成已隔离/);
});

test('旧 summary 缺字段时写「未记录」，不写成 0 或「否」', async (t) => {
  const s = baseSummary();
  delete s.sandbox; delete s.job_assigned; delete s.oversize_events;
  const md = await render(s, baseAnalysis(), null, t);
  assert.match(md, /沙箱：_未记录_/);
  assert.match(md, /Job Object：_未记录_/);
  assert.match(md, /超限事件：_未统计_/);
});

test('没传 review 时报告声明「没有裁决」，不能读成放行', async (t) => {
  const md = await render(baseSummary(), baseAnalysis(), null, t);
  assert.match(md, /没有做策略裁决/);
  assert.match(md, /没有裁决不等于放行/);
});

test('传了 review 时逐条给出裁决与 enforced-by / declared-only', async (t) => {
  const review = {
    policy_loaded: true,
    pass: true,
    reviewRequired: true,
    applied: false,
    allowed: 1,
    denied: 0,
    decisions: [{ target: 'document', property: 'body', action: 'add_mock_property', verdict: 'allow' }],
    declared: { allow: ['add_mock_property'], deny: ['exec_system_command', 'read_arbitrary_file', 'network_egress'] },
    notice: 'reviewRequired: true -- nothing here has been applied',
  };
  const md = await render(baseSummary(), baseAnalysis(), review, t);
  assert.match(md, /策略文件：已加载/);
  assert.match(md, /已应用：否/);
  assert.match(md, /\| `add_mock_property` \| allow \| declared-only \|/);
  // deny 项必须出现在「策略里声明过的动作」表里，并逐条写明真执行者 ——
  // 否则读者会把 deny 读成「有人在按它拦」。
  assert.match(md, /### 策略里声明过的动作/);
  assert.match(md, /\| `exec_system_command` \| deny \| enforced-by child broker spawn\.mode \|/);
  assert.match(md, /\| `read_arbitrary_file` \| deny \| enforced-by Node permission model read allow-list \|/);
  assert.match(md, /\| `network_egress` \| deny \| enforced-by net\.mode \(default off\) plus the net observer \|/);
});

test('策略没加载时报告说清「读不到 ≠ 没有」', async (t) => {
  const review = { policy_loaded: false, pass: false, reviewRequired: true, applied: false, allowed: 0, denied: 1,
    decisions: [{ target: 'document', property: 'body', action: 'add_mock_property', verdict: 'deny' }],
    notice: 'no policy loaded: every recommendation is unclassified and treated as deny' };
  const md = await render(baseSummary(), baseAnalysis(), review, t);
  assert.match(md, /\*\*未加载\*\*/);
  assert.match(md, /读不到策略不等于没有策略/);
});

test('enforcement 表：三个 deny 项有执行者，四个补环境动作是 declared-only', () => {
  for (const action of ['exec_system_command', 'read_arbitrary_file', 'network_egress']) {
    const e = enforcementFor(action);
    assert.equal(typeof e.enforced_by, 'string', action + ' 应该指名执行者');
    assert.equal(e.declared_only, undefined);
    assert.match(enforcementLabel(action), /^enforced-by /);
  }
  for (const action of ['add_mock_property', 'add_mock_method', 'add_mock_object', 'add_test_fixture']) {
    assert.equal(enforcementFor(action).declared_only, true, action + ' 不该声称有人执行');
    assert.equal(enforcementLabel(action), 'declared-only');
  }
});

test('未知动作按 declared-only 处理：未知不该被读成安全', () => {
  const e = enforcementFor('rm_rf_everything');
  assert.equal(e.declared_only, true);
  assert.equal(e.enforced_by, undefined);
  assert.equal(enforcementLabel('rm_rf_everything'), 'declared-only');
});
