import { test } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { buildChildArgs } from '../../apps/runtime-host/src/index.mjs';

const cfg = { runtime: { permissionModel: true } };
const sample = path.resolve('samples/authorized/probe-perm.mjs');
const traceDir = path.resolve('traces/unit-args');

function readPathsOf(args) {
  return args.filter((a) => a.startsWith('--allow-fs-read=')).map((a) => a.slice('--allow-fs-read='.length));
}

test('buildChildArgs: 不把整个项目根放进可读面', () => {
  const args = buildChildArgs({ sample, traceDir, cfg });
  const projectRoot = path.resolve('.');
  const reads = readPathsOf(args);
  assert.equal(reads.includes(projectRoot), false, 'project root must not be readable by the sample');
});

test('buildChildArgs: 样本目录、harness 模块面、trace 目录都可读', () => {
  const args = buildChildArgs({ sample, traceDir, cfg });
  const reads = readPathsOf(args);
  assert.ok(reads.includes(path.dirname(sample)));
  assert.ok(reads.includes(path.resolve('packages')), 'packages must be readable: the child imports them');
  assert.ok(reads.includes(path.resolve('apps', 'runtime-host', 'src')), 'the bootstrap script itself lives here');
  assert.ok(reads.includes(traceDir));
});

test('buildChildArgs: 策略目录与仓库杂物不在可读面', () => {
  const args = buildChildArgs({ sample, traceDir, cfg });
  const reads = readPathsOf(args);
  // 样本能读 config/ 就能照着 policy.json 挑没被 deny 的动作，这条是 P0 的原始动机。
  assert.equal(reads.includes(path.resolve('config')), false);
  assert.equal(reads.includes(path.resolve('tests')), false);
  assert.equal(reads.includes(path.resolve('scripts')), false);
});

test('buildChildArgs: 关掉权限模型时不给任何 --allow-fs-*', () => {
  const args = buildChildArgs({ sample, traceDir, cfg: { runtime: { permissionModel: false } } });
  assert.equal(args.some((a) => a.startsWith('--allow-fs-read=')), false);
  assert.equal(args.includes('--permission'), false);
});

test('buildChildArgs: allowChildProcess 只在显式 true 时透传', () => {
  const off = buildChildArgs({ sample, traceDir, cfg });
  assert.equal(off.includes('--allow-child-process'), false);
  const on = buildChildArgs({ sample, traceDir, cfg: { runtime: { permissionModel: true, allowChildProcess: true } } });
  assert.equal(on.includes('--allow-child-process'), true);
});
