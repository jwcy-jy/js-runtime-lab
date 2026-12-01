// B5 的回归护栏：reviewRequired 是声明，不是执行。
//
// 之前网关（apps/mcp-server/src/index.mjs）跑完 analyze 就把 recommendations 原样返回，
// 既不裁决也不带 reviewRequired，于是 config/policy.json 里那句 reviewRequired: true
// 全仓没有任何消费者。读到那份输出的调用方无从区分「这条建议已确认」
// 与「这条建议只是被列出来了」—— 而这两件事在补环境里后果完全不同。
//
// reviewOutcome() 是那个出口：applied 恒为 false，allowed 与 denied 分开数，
// 策略没加载时全判 deny 而不是放行。

import { test } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPolicy, reviewOutcome } from '../../packages/policy-engine/src/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function analysis(recs) {
  return { observations: [], derivations: [], inferences: [], recommendations: recs };
}
function rec(action, over) {
  return Object.assign({
    target: 'navigator', property: 'userAgent', action, risk: 'low', requires_validation: true,
  }, over);
}

const POLICY = { allow: ['add_mock_property'], deny: [], reviewRequired: true };

test('reviewOutcome: allowed 与 denied 分开数，且 applied 恒为 false', () => {
  const r = reviewOutcome(analysis([rec('add_mock_property'), rec('add_mock_method')]), POLICY);
  assert.equal(r.policy_loaded, true);
  assert.equal(r.pass, false);
  assert.equal(r.allowed, 1);
  assert.equal(r.denied, 1);
  // 这是 B5 的实质断言：裁决过了不等于应用了。
  assert.equal(r.applied, false);
  assert.equal(r.reviewRequired, true);
  assert.match(r.notice, /reviewRequired: true/);
  assert.match(r.notice, /nothing here has been applied/);
});

test('reviewOutcome: 全部放行时 pass 为真，仍不动 applied', () => {
  const r = reviewOutcome(analysis([rec('add_mock_property')]), POLICY);
  assert.equal(r.pass, true);
  assert.equal(r.allowed, 1);
  assert.equal(r.denied, 0);
  assert.equal(r.applied, false);
});

test('reviewOutcome: 策略没加载时全判 deny，而不是放行', () => {
  const r = reviewOutcome(analysis([rec('add_mock_property'), rec('add_mock_property')]), null);
  assert.equal(r.policy_loaded, false);
  assert.equal(r.allowed, 0);
  assert.equal(r.denied, 2);
  assert.equal(r.pass, false);
  assert.equal(r.applied, false);
  // 读不到策略不等于没有策略：notice 必须说清是"没加载"，不是"没通过"。
  assert.match(r.notice, /no policy loaded/);
});

test('reviewOutcome: decisions 保留原建议字段并附上裁决', () => {
  const r = reviewOutcome(analysis([rec('add_mock_property', { target: 'document', property: 'body' })]), POLICY);
  const d = r.decisions[0];
  assert.equal(d.target, 'document');
  assert.equal(d.property, 'body');
  assert.equal(d.action, 'add_mock_property');
  assert.equal(d.risk, 'low');
  assert.equal(d.verdict, 'allow');
  assert.equal(d.review, true);
});

test('reviewOutcome: 不改动传进来的 analysis', () => {
  const a = analysis([rec('add_mock_property')]);
  const before = JSON.stringify(a);
  reviewOutcome(a, POLICY);
  assert.equal(JSON.stringify(a), before);
});

test('reviewOutcome: 仓库里的 config/policy.json 认那四种补环境动作', async () => {
  const policy = await loadPolicy(path.join(ROOT, 'config/policy.json'));
  const actions = ['add_mock_property', 'add_mock_method', 'add_mock_object', 'add_test_fixture'];
  const r = reviewOutcome(analysis(actions.map((x) => rec(x))), policy);
  assert.deepEqual(r.decisions.map((d) => d.verdict), ['allow', 'allow', 'allow', 'allow']);
  assert.equal(r.pass, true);
  assert.equal(r.applied, false);
  // deny 列表里的三项不是补环境动作，永远走不到这里 —— 它们由 L0–L3 拦，
  // 这一点写在 README 的 policy 段，不靠这份裁决兜底。
  assert.equal(r.reviewRequired, true);
});
