// B7 的回归测试：预期失败的判据必须是机制，不是文件名，也不是 status。
//
// 这些断言针对的是「声明会不会烂掉」，不是「这三个样本今天失败了吗」。
// 后者的证据是 scripts/check-expectations.mjs --traces 的实测输出，
// 这里测的是判据本身：错的原因不许通过，声明过期不许沉默。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probeSandbox } from '../../apps/runtime-host/src/sandbox/runner.mjs';
import {
  READABLE,
  buildView,
  evaluate,
  expectationFor,
  parseExpectations,
  validateExpectations,
} from '../../apps/trace-analyzer/src/expectations.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function declared(over) {
  return Object.assign({
    why: 'the broker refuses the spawn',
    disconfirmed_by: 'spawn_denied is 0 while status is still failed',
    mechanism: [
      { path: 'status', op: 'equals', value: 'failed' },
      { path: 'spawn_denied', op: 'gte', value: 1 },
    ],
  }, over || {});
}

function view(over) {
  return buildView({
    summary: Object.assign({
      status: 'failed',
      sandbox: 'job-object',
      exit_code: 1,
      timed_out: false,
      total_events: 2,
      spawn_denied: 1,
      spawn: { spawned: 0, denied: 1, byReason: { mode_deny: 1 } },
      callers: { 'child.mjs@main': 1 },
    }, over && over.summary),
    result: Object.assign({ error: '[child-broker] spawn denied: mode_deny' }, over && over.result),
    events: [],
  });
}

test('view 只暴露白名单里的根字段', () => {
  const v = view();
  for (const key of Object.keys(v)) {
    assert.ok(READABLE.includes(key), 'view exposes ' + key + ' which is not in READABLE');
  }
  // 未知不等于零：summary 没带 exceptions 时不能兜底成 0 个异常。
  const noExceptions = buildView({ summary: { status: 'failed' }, result: null, events: [] });
  assert.equal(noExceptions.exceptions_count, null);
});

test('全部谓词命中才算预期失败', () => {
  const verdict = evaluate(declared(), view());
  assert.equal(verdict.outcome, 'expected_failure');
  assert.equal(verdict.failures.length, 0);
  assert.equal(verdict.why, 'the broker refuses the spawn');
});

test('换了原因的同状态失败不算预期失败', () => {
  // 这一条是 B7 的核心：status 一样是 failed，但 spawn 没有被拒。
  const v = view({ summary: { spawn_denied: 0, spawn: { spawned: 0, denied: 0, byReason: {} } }, result: { error: 'something else broke' } });
  const verdict = evaluate(declared(), v);
  assert.equal(verdict.outcome, 'unexpected_failure');
  assert.equal(verdict.failures.length, 1);
  assert.equal(verdict.failures[0].path, 'spawn_denied');
  assert.equal(verdict.failures[0].actual, 0);
});

test('声明为预期失败却跑通了，是声明过期而不是通过', () => {
  const v = view({ summary: { status: 'completed', exit_code: 0 } });
  const verdict = evaluate(declared(), v);
  assert.equal(verdict.outcome, 'unexpected_pass');
});

test('没有声明的样本不会被当成预期失败', () => {
  const verdict = evaluate(null, view());
  assert.equal(verdict.outcome, 'unexpected_failure');
  assert.equal(verdict.declared, false);
  assert.equal(evaluate(null, view({ summary: { status: 'completed', exit_code: 0 } })).outcome, 'no_expectation');
});

test('只读 status 的声明被判为不是机制', () => {
  const problems = validateExpectations({ samples: { 'x.mjs': declared({ mechanism: [{ path: 'status', op: 'equals', value: 'failed' }] }) } });
  assert.ok(problems.some((p) => /reads only status/.test(p)), 'expected a "reads only status" problem, got: ' + problems.join(' | '));
});

test('缺 why / disconfirmed_by / mechanism 都报出来', () => {
  const problems = validateExpectations({ samples: { 'x.mjs': { mechanism: [] } } });
  assert.ok(problems.some((p) => /why: required/.test(p)));
  assert.ok(problems.some((p) => /disconfirmed_by: required/.test(p)));
  assert.ok(problems.some((p) => /mechanism: at least one predicate/.test(p)));
});

test('不受支持的 op 与不可读的路径都被拒', () => {
  const problems = validateExpectations({ samples: { 'x.mjs': declared({ mechanism: [
    { path: 'status', op: 'equals', value: 'failed' },
    { path: 'pid', op: 'equals', value: 1 },
    { path: 'spawn_denied', op: 'approximately', value: 1 },
  ] }) } });
  assert.ok(problems.some((p) => /"pid" is not readable/.test(p)), problems.join(' | '));
  assert.ok(problems.some((p) => /"approximately" is not supported/.test(p)), problems.join(' | '));
});

test('嵌套字段的主字段在白名单内即可读', () => {
  const problems = validateExpectations({ samples: { 'x.mjs': declared({ mechanism: [
    { path: 'status', op: 'equals', value: 'failed' },
    { path: 'spawn_by_reason.mode_deny', op: 'gte', value: 1 },
  ] }) } });
  assert.deepEqual(problems, []);
  const verdict = evaluate(declared({ mechanism: [
    { path: 'status', op: 'equals', value: 'failed' },
    { path: 'spawn_by_reason.mode_deny', op: 'gte', value: 1 },
  ] }), view());
  assert.equal(verdict.outcome, 'expected_failure');
});

test('仓库里的 expectations.json 通过校验，且每条声明都带机制', () => {
  const table = parseExpectations(readFileSync(path.join(ROOT, 'samples/authorized/expectations.json'), 'utf8'));
  assert.deepEqual(validateExpectations(table), []);
  for (const name of Object.keys(table.samples)) {
    assert.ok(table.samples[name].mechanism.some((p) => p.path !== 'status'), name + ' declares nothing but status');
  }
});

// 上面十条测的是判据，这一条测的是接线：run-one 真的会因为这个判据退出 3。
// 只测判据而不测接线，等于把「改回 exit 1」这种回归留给用户去发现。
test('run-one 对已声明的样本退出 3，对未声明的样本不退出 3', async (t) => {
  const sandbox = await probeSandbox();
  assert.equal(typeof sandbox.available, 'boolean');
  if (!sandbox.available) { t.skip('sandbox unavailable here: ' + sandbox.reason); return; }
  const runOne = (name) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts/run-one.mjs'), 'samples/authorized/' + name + '.mjs', '--quiet'], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.on('close', (code) => resolve({ code, out }));
  });

  const declared = await runOne('crash-tree');
  assert.equal(declared.code, 3, 'declared sample should exit 3\n' + declared.out);
  assert.match(declared.out, /expectation\s*: expected_failure/);
  assert.match(declared.out, /mechanism\s*:\s*the child broker refuses/);

  const undeclared = await runOne('sleep');
  assert.equal(undeclared.code, 0, 'a sample that completes must not exit 3\n' + undeclared.out);
  assert.match(undeclared.out, /expectation\s*: no_expectation/);
});

test('按文件名取声明，路径写全也能取到', () => {
  const table = parseExpectations('{"samples":{"a.mjs":{"why":"w","disconfirmed_by":"d","mechanism":[{"path":"status","op":"equals","value":"failed"},{"path":"spawn_denied","op":"gt","value":0}]}}}');
  assert.ok(expectationFor(table, 'samples/authorized/a.mjs'));
  assert.ok(expectationFor(table, 'a.mjs'));
  assert.equal(expectationFor(table, 'b.mjs'), null);
  assert.deepEqual(validateExpectations(table), []);
});
