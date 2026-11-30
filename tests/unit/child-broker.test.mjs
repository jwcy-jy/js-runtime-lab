// Unit tests for packages/child-broker (v2.0.0).
// 这些用例不启动任何真实进程：cp 是注入的假对象，断言的是
// 「broker 会怎样调用 spawn」以及「拒绝时抛出什么」，所以可以在任何平台上跑。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  DENY_CODE,
  DENY_REASONS,
  DEFAULT_BROKER_CONFIG,
  ENV_ALLOW,
  ENV_NEVER,
  HANDSHAKE_PREFIX,
  normalizeBrokerConfig,
  createDenial,
  createNonce,
  isHandshakeLine,
  isNodeExecutable,
  isFlagLike,
  sanitizeArgs,
  buildSandboxEnv,
  buildSupervisedArgv,
  activeProcessLimit,
  waitForHandshake,
  defaultPreloadUrl,
  preloadPathFromUrl,
  installChildBroker,
} from '../../packages/child-broker/src/index.mjs';

const NODE_BIN = 'C:/fake/bin/node.exe';
const API_NAMES = ['spawn', 'execFile', 'fork', 'exec', 'spawnSync', 'execFileSync'];

function makeCp() {
  const calls = [];
  const cp = { calls };
  for (const name of API_NAMES) {
    cp[name] = function (...args) {
      calls.push({ name, args });
      return { pid: 4321, fake: true };
    };
  }
  return cp;
}

function makeAudit() {
  const events = [];
  return {
    events,
    emit: function (kind, property, op, action, details) {
      events.push({ kind, property, op, action, details });
    },
  };
}

function denyReason(fn) {
  try {
    fn();
  } catch (err) {
    assert.equal(err.code, DENY_CODE, 'expected ' + DENY_CODE + ', got ' + err.code);
    return err.reason;
  }
  assert.fail('expected the call to be denied, but it went through');
}

test('config: defaults are the strict side, and unknown modes fall back to deny', function () {
  const d = normalizeBrokerConfig();
  assert.equal(d.mode, 'deny');
  assert.equal(d.maxDepth, DEFAULT_BROKER_CONFIG.maxDepth);
  assert.equal(d.maxSpawns, DEFAULT_BROKER_CONFIG.maxSpawns);
  assert.equal(d.allowNode, true);

  assert.equal(normalizeBrokerConfig({ mode: 'supervise' }).mode, 'supervise');
  assert.equal(normalizeBrokerConfig({ mode: 'SUPERVISE' }).mode, 'supervise');
  assert.equal(normalizeBrokerConfig({ mode: 'allow' }).mode, 'deny');
  assert.equal(normalizeBrokerConfig({ mode: '' }).mode, 'deny');
  assert.equal(normalizeBrokerConfig({ mode: null }).mode, 'deny');
});

test('config: the handshake timeout has a slow-CI default and cannot be zeroed away', function () {
  assert.equal(normalizeBrokerConfig().handshakeTimeoutMs, DEFAULT_BROKER_CONFIG.handshakeTimeoutMs);
  assert.equal(DEFAULT_BROKER_CONFIG.handshakeTimeoutMs, 2000, 'design said 500; cold Windows CI needs more');
  assert.equal(normalizeBrokerConfig({ handshakeTimeoutMs: '750' }).handshakeTimeoutMs, 750);
  assert.equal(normalizeBrokerConfig({ handshakeTimeoutMs: 12.9 }).handshakeTimeoutMs, 12);
  // 0 / 负数 / 垃圾一律回落到默认值：一个 0ms 的超时会把每个子进程都杀掉，
  // 而且现场看起来像「preload 有问题」，排查方向会被彻底带偏。
  assert.equal(normalizeBrokerConfig({ handshakeTimeoutMs: 0 }).handshakeTimeoutMs, 2000);
  assert.equal(normalizeBrokerConfig({ handshakeTimeoutMs: -5 }).handshakeTimeoutMs, 2000);
  assert.equal(normalizeBrokerConfig({ handshakeTimeoutMs: 'soon' }).handshakeTimeoutMs, 2000);
});

test('config: numeric fields are floored, and negatives fall back instead of widening', function () {
  const c = normalizeBrokerConfig({ maxDepth: '3', maxSpawns: 2.9 });
  assert.equal(c.maxDepth, 3);
  assert.equal(c.maxSpawns, 2);
  assert.equal(normalizeBrokerConfig({ maxDepth: -1 }).maxDepth, DEFAULT_BROKER_CONFIG.maxDepth);
  assert.equal(normalizeBrokerConfig({ maxSpawns: 'nope' }).maxSpawns, DEFAULT_BROKER_CONFIG.maxSpawns);
  assert.equal(normalizeBrokerConfig({ allowNode: false }).allowNode, false);
  assert.equal(normalizeBrokerConfig({ allowNode: 'no' }).allowNode, true, 'only an explicit false turns it off');
});

test('denial: carries a stable code, a closed-vocabulary reason, and the target', function () {
  assert.equal(DENY_REASONS.length, 10);
  for (const r of ['mode_deny', 'depth_exceeded', 'budget_exhausted', 'non_node_not_allowed',
    'shell_not_allowed', 'detached_not_allowed', 'flag_injection', 'sync_not_supported', 'no_target',
    'handshake_timeout']) {
    assert.ok(DENY_REASONS.indexOf(r) >= 0, 'missing reason in vocabulary: ' + r);
  }
  const err = createDenial('flag_injection', { target: 'node', flags: ['--allow-fs-read=*'] });
  assert.equal(err.code, DENY_CODE);
  assert.equal(err.reason, 'flag_injection');
  assert.equal(err.target, 'node');
  assert.deepEqual(err.flags, ['--allow-fs-read=*']);
  assert.ok(err.message.includes('flag_injection'));
  assert.ok(err.message.includes('(node)'));
  assert.equal(createDenial('mode_deny').target, undefined);
});

test('executable test: node by basename or by resolved path, nothing else', function () {
  assert.equal(isNodeExecutable('node', NODE_BIN), true);
  assert.equal(isNodeExecutable('NODE.EXE', NODE_BIN), true);
  assert.equal(isNodeExecutable(NODE_BIN, NODE_BIN), true);
  assert.equal(isNodeExecutable('nodejs', NODE_BIN), true);
  assert.equal(isNodeExecutable('C:/Windows/System32/cmd.exe', NODE_BIN), false);
  assert.equal(isNodeExecutable('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', NODE_BIN), false);
  assert.equal(isNodeExecutable('node', ''), true);
  assert.equal(isNodeExecutable('', NODE_BIN), false);
  assert.equal(isNodeExecutable(null, NODE_BIN), false);
});

test('flag test: one flag-shaped token poisons the whole call', function () {
  assert.equal(isFlagLike('-'), true);
  assert.equal(isFlagLike('--allow-fs-read=*'), true);
  assert.equal(isFlagLike('x.mjs'), false);
  assert.equal(isFlagLike(''), false);
  assert.equal(isFlagLike(42), false);

  const r = sanitizeArgs(['a.mjs', '--allow-fs-read=*', 'b']);
  assert.equal(r.ok, false);
  assert.deepEqual(r.rejected, ['--allow-fs-read=*']);
  assert.deepEqual(r.args, ['a.mjs', 'b'], 'kept tokens are reported but the caller must still refuse');
  assert.deepEqual(sanitizeArgs(undefined), { ok: true, args: [], rejected: [] });
  assert.equal(sanitizeArgs(['a', 'b']).ok, true);
});

test('argv: the broker writes the prefix, the sample only appends after the target', function () {
  const argv = buildSupervisedArgv({
    target: 'C:/s/sample.mjs',
    args: ['one', 'two'],
    readPaths: ['C:/s'],
    writePaths: ['C:/t'],
    permissionModel: true,
    preloadUrl: 'file:///C:/p/preload.mjs',
  });
  assert.equal(argv[0], '--permission');
  assert.ok(argv.includes('--allow-fs-read=' + path.resolve('C:/s')));
  assert.ok(argv.includes('--allow-fs-write=' + path.resolve('C:/t')));
  const importAt = argv.indexOf('--import');
  assert.ok(importAt > 0);
  assert.equal(argv[importAt + 1], 'file:///C:/p/preload.mjs');
  assert.equal(argv[argv.length - 3], 'C:/s/sample.mjs', 'target comes after every broker-owned flag');
  assert.deepEqual(argv.slice(-2), ['one', 'two']);
  assert.equal(argv.includes('--allow-child-process'), false);
});

test('argv: allowChildProcess is decided by depth, and permissionModel can be turned off', function () {
  const withChild = buildSupervisedArgv({ target: 'C:/s/x.mjs', allowChildProcess: true, readPaths: ['C:/s'] });
  assert.ok(withChild.includes('--allow-child-process'));

  const noPerm = buildSupervisedArgv({ target: 'C:/s/x.mjs', permissionModel: false });
  assert.deepEqual(noPerm, ['C:/s/x.mjs']);

  const reason = denyReason(function () {
    buildSupervisedArgv({ target: 'C:/s/x.mjs', args: ['--allow-fs-read=*'] });
  });
  assert.equal(reason, 'flag_injection');
});

test('budget: ActiveProcessLimit leaves room for the host plus every allowed child', function () {
  assert.equal(activeProcessLimit(4, 1), 5);
  assert.equal(activeProcessLimit(2, 3), 7);
  assert.equal(activeProcessLimit(0, 1), 1);
  assert.equal(activeProcessLimit(), 5);
});

test('deny mode: all six entry points throw JRL_SPAWN_DENIED with mode_deny', function () {
  const cp = makeCp();
  const audit = makeAudit();
  const broker = installChildBroker({ config: { mode: 'deny' }, cp: cp, nodeBin: NODE_BIN, emit: audit.emit });
  assert.equal(broker.mode, 'deny');

  assert.equal(denyReason(function () { cp.spawn('node', ['x.mjs']); }), 'mode_deny');
  assert.equal(denyReason(function () { cp.execFile('node', ['x.mjs']); }), 'mode_deny');
  assert.equal(denyReason(function () { cp.fork('C:/s/child.mjs'); }), 'mode_deny');
  assert.equal(denyReason(function () { cp.exec('dir'); }), 'mode_deny');
  assert.equal(denyReason(function () { cp.spawnSync('node', ['x.mjs']); }), 'mode_deny');
  assert.equal(denyReason(function () { cp.execFileSync('node', ['x.mjs']); }), 'mode_deny');

  assert.equal(cp.calls.length, 0, 'denied calls must not reach the real spawn');
  assert.equal(audit.events.length, 6);
  for (const ev of audit.events) {
    assert.equal(ev.kind, 'child_process');
    assert.equal(ev.op, 'spawn');
    assert.equal(ev.action, 'blocked');
    assert.equal(ev.details.action, 'denied');
    assert.equal(ev.details.reason, 'mode_deny');
    assert.equal(ev.details.mode, 'deny');
  }
  assert.equal(broker.stats.denied, 6);
  assert.equal(broker.stats.byReason.mode_deny, 6);
  assert.equal(broker.stats.spawned, 0);
  broker.uninstall();
});

test('supervise: spawn is retargeted at the broker-chosen node with the built argv', function () {
  const cp = makeCp();
  const audit = makeAudit();
  const broker = installChildBroker({
    config: { mode: 'supervise', maxSpawns: 4, maxDepth: 1 },
    cp: cp,
    nodeBin: NODE_BIN,
    readPaths: ['C:/s'],
    writePaths: ['C:/t'],
    emit: audit.emit,
  });

  const child = cp.spawn('node', ['x.mjs', 'flagless'], { cwd: 'D:/somewhere', env: { A: '1' } });
  assert.equal(cp.calls.length, 1);
  const call = cp.calls[0];
  assert.equal(call.args[0], NODE_BIN, 'the sample cannot pick the executable');
  const argv = call.args[1];
  assert.equal(argv[0], '--permission');
  assert.equal(argv[argv.length - 2], 'x.mjs', 'the script comes after every broker-owned flag');
  assert.equal(argv[argv.length - 1], 'flagless');
  assert.equal(argv.includes('node'), false, 'the sample-supplied executable must not survive into argv');
  const opts = call.args[2];
  assert.equal(opts.cwd, undefined, 'cwd is always ignored');
  // 样本给的 env 整份丢弃。实测 NODE_OPTIONS 一条就能 --import 抢在 preload 之前执行，
  // 也能 --allow-fs-read=* 读遍 C:/Windows —— 挑拣合并漏一个就全废。
  assert.equal(opts.env.A, undefined, 'the sample-supplied env must not survive');
  assert.equal(typeof opts.env, 'object');
  assert.equal(opts.env.JRL_SPAWN_MODE, 'supervise', 'strategy is injected, not inherited');

  assert.equal(child.pid, null, 'the sample must not learn a real pid');
  assert.equal(broker.stats.spawned, 1);
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].action, 'observed');
  assert.equal(audit.events[0].details.action, 'spawned');
  assert.ok(audit.events[0].property.indexOf('x.mjs') > 0);
  broker.uninstall();
});

test('supervise: spawn without a script is refused as no_target', function () {
  const cp = makeCp();
  const b = installChildBroker({ config: { mode: 'supervise' }, cp: cp, nodeBin: NODE_BIN, emit: function () {} });
  // node 没有脚本参数就进 REPL —— 那是一个交互式 shell，比 exec 更难审计。
  assert.equal(denyReason(function () { cp.spawn('node'); }), 'no_target');
  assert.equal(denyReason(function () { cp.spawn('node', []); }), 'no_target');
  assert.equal(cp.calls.length, 0, 'nothing may be started without a target script');
  b.uninstall();
});

test('supervise: budget, depth, and non-node targets are refused before any spawn', function () {
  const cpA = makeCp();
  const a = installChildBroker({ config: { mode: 'supervise', maxSpawns: 2 }, cp: cpA, nodeBin: NODE_BIN, emit: function () {} });
  cpA.spawn('node', ['a.mjs']);
  cpA.spawn('node', ['b.mjs']);
  assert.equal(cpA.calls.length, 2);
  assert.equal(denyReason(function () { cpA.spawn('node', ['c.mjs']); }), 'budget_exhausted');
  assert.equal(cpA.calls.length, 2, 'the exhausted call never reaches spawn');
  a.uninstall();

  const cpB = makeCp();
  const b = installChildBroker({ config: { mode: 'supervise', maxDepth: 1 }, depth: 1, cp: cpB, nodeBin: NODE_BIN, emit: function () {} });
  assert.equal(denyReason(function () { cpB.spawn('node', ['x.mjs']); }), 'depth_exceeded');
  b.uninstall();

  const cpC = makeCp();
  const c = installChildBroker({ config: { mode: 'supervise' }, cp: cpC, nodeBin: NODE_BIN, emit: function () {} });
  assert.equal(denyReason(function () { cpC.spawn('C:/Windows/System32/cmd.exe', ['/c', 'dir']); }), 'non_node_not_allowed');
  assert.equal(denyReason(function () { cpC.spawn('powershell.exe', []); }), 'non_node_not_allowed');
  assert.equal(cpC.calls.length, 0);
  c.uninstall();

  const cpD = makeCp();
  const d = installChildBroker({ config: { mode: 'supervise', allowNode: false }, cp: cpD, nodeBin: NODE_BIN, emit: function () {} });
  assert.equal(denyReason(function () { cpD.spawn('node', ['x.mjs']); }), 'non_node_not_allowed');
  d.uninstall();
});

test('supervise: shell, detached, exec, and the sync APIs stay refused', function () {
  const cp = makeCp();
  const broker = installChildBroker({ config: { mode: 'supervise' }, cp: cp, nodeBin: NODE_BIN, emit: function () {} });
  assert.equal(denyReason(function () { cp.spawn('node', [], { shell: true }); }), 'shell_not_allowed');
  assert.equal(denyReason(function () { cp.spawn('node', [], { detached: true }); }), 'detached_not_allowed');
  assert.equal(denyReason(function () { cp.exec('echo hi'); }), 'shell_not_allowed');
  assert.equal(denyReason(function () { cp.spawnSync('node', ['x.mjs']); }), 'sync_not_supported');
  assert.equal(denyReason(function () { cp.execFileSync('node', ['x.mjs']); }), 'sync_not_supported');
  assert.equal(cp.calls.length, 0);
  broker.uninstall();
});

test('supervise: a flag in the sample args is refused instead of silently dropped', function () {
  const cp = makeCp();
  const audit = makeAudit();
  const broker = installChildBroker({ config: { mode: 'supervise' }, cp: cp, nodeBin: NODE_BIN, emit: audit.emit });
  assert.equal(denyReason(function () { cp.spawn('node', ['--allow-fs-read=*']); }), 'flag_injection');
  assert.equal(denyReason(function () { cp.execFile('node', ['x.mjs', '--eval=1']); }), 'flag_injection');
  assert.equal(cp.calls.length, 0, 'the privilege-escalation argv must never be constructed');
  assert.deepEqual(audit.events[0].details.flags, ['--allow-fs-read=*']);
  broker.uninstall();
});

test('supervise: execFile keeps its callback and swaps the executable', function () {
  const cp = makeCp();
  const broker = installChildBroker({ config: { mode: 'supervise' }, cp: cp, nodeBin: NODE_BIN, emit: function () {} });
  const cb = function () {};
  cp.execFile('node', ['x.mjs'], { cwd: 'D:/x' }, cb);
  const call = cp.calls[0];
  assert.equal(call.name, 'execFile');
  assert.equal(call.args[0], NODE_BIN);
  assert.equal(call.args[1][0], '--permission');
  assert.equal(call.args[call.args.length - 1], cb);
  assert.equal(call.args[2].cwd, undefined);
  broker.uninstall();
});

test('supervise: execFile without a callback stays callable', function () {
  // execFile(cmd, args) 不带回调是合法的原生签名。包装层若无条件把最后一个参数
  // 当回调转发，node 会抛 ERR_INVALID_ARG_TYPE —— 那是包装把能跑的调用弄坏了。
  const cp = makeCp();
  const broker = installChildBroker({ config: { mode: 'supervise' }, cp: cp, nodeBin: NODE_BIN, emit: function () {} });
  cp.execFile('node', ['x.mjs']);
  const call = cp.calls[0];
  assert.equal(call.name, 'execFile');
  assert.equal(call.args.length, 4, 'arity stays 4: cmd, args, options, callback');
  assert.equal(call.args[3], undefined, 'no callback is invented');
  assert.equal(call.args[2].shell, undefined);
  broker.uninstall();
});

test('supervise: execFile with an options object and no callback drops neither', function () {
  const cp = makeCp();
  const broker = installChildBroker({ config: { mode: 'supervise' }, cp: cp, nodeBin: NODE_BIN, emit: function () {} });
  cp.execFile('node', ['x.mjs'], { windowsHide: true });
  const call = cp.calls[0];
  assert.equal(call.args[3], undefined);
  assert.equal(call.args[2].windowsHide, true, 'caller options survive the rewrite');
  broker.uninstall();
});

test('supervise: fork keeps ipc stdio and passes the flags through execArgv', function () {
  const cp = makeCp();
  const broker = installChildBroker({ config: { mode: 'supervise', maxDepth: 2 }, cp: cp, nodeBin: NODE_BIN, readPaths: ['C:/s'], emit: function () {} });
  cp.fork('C:/s/child.mjs', ['plain']);
  const call = cp.calls[0];
  const opts = call.args[2];
  assert.equal(call.args[0], 'C:/s/child.mjs', 'fork still names the module, not node');
  assert.equal(opts.execPath, NODE_BIN);
  assert.equal(opts.execArgv[0], '--permission');
  assert.equal(opts.execArgv.indexOf('C:/s/child.mjs'), -1, 'the module path does not leak into execArgv');
  assert.deepEqual(opts.stdio, ['ignore', 'ignore', 'ignore', 'ipc']);
  assert.equal(opts.stdio[3], 'ipc');
  assert.equal(broker.stats.spawned, 1);
  broker.uninstall();
});

test('uninstall: every patched function is restored, and a second call is harmless', function () {
  const cp = makeCp();
  const before = {};
  for (const name of API_NAMES) before[name] = cp[name];
  const broker = installChildBroker({ config: { mode: 'supervise' }, cp: cp, nodeBin: NODE_BIN, emit: function () {} });
  for (const name of API_NAMES) assert.notEqual(cp[name], before[name], name + ' should be patched');
  broker.uninstall();
  for (const name of API_NAMES) assert.equal(cp[name], before[name], name + ' should be restored');
  cp.spawn('C:/Windows/System32/cmd.exe', ['/c', 'dir']);
  assert.equal(cp.calls.length, 1, 'after uninstall the original goes through');
  broker.uninstall();
});

test('install is usable when a platform lacks one of the six entry points', function () {
  const cp = { calls: [] };
  cp.spawn = function (...args) { cp.calls.push(args); return { pid: 1 }; };
  const broker = installChildBroker({ config: { mode: 'supervise' }, cp: cp, nodeBin: NODE_BIN, emit: function () {} });
  assert.equal(broker.installed, true);
  assert.equal(typeof cp.execFile, 'undefined', 'broker must not fabricate a missing API');
  cp.spawn('node', ['x.mjs']);
  assert.equal(cp.calls.length, 1);
  broker.uninstall();
});

test('esm: patching the real module also updates the named-import namespace', async function () {
  // 这条用例故意用真的 node:child_process：要验的正是「ESM 命名导入是快照」这件事本身，
  // 而快照行为只发生在真实模块上，注入的假对象验不出来。
  // 全程不 spawn，装完立刻卸，命中的是 deny 分支，不会碰真实进程。
  const real = await import('node:child_process');
  const before = real.spawn;
  const broker = installChildBroker({ config: { mode: 'deny' }, emit: function () {} });
  try {
    const viaNamespace = (await import('node:child_process')).spawn;
    assert.notEqual(viaNamespace, before, 'namespace must follow the patch, not the pre-patch snapshot');
    assert.equal(viaNamespace, real.default.spawn, 'namespace and the CJS default must agree after sync');
    const { spawn: named } = await import('node:child_process');
    assert.equal(named, viaNamespace, 'a late named import must get the patched function');
    assert.throws(function () { named('node', ['x.mjs']); }, function (err) {
      return err && err.code === DENY_CODE && err.reason === 'mode_deny';
    }, 'the patched function reached through the namespace must still enforce the policy');
  } finally {
    broker.uninstall();
  }
  const after = (await import('node:child_process')).spawn;
  assert.equal(after, before, 'uninstall must restore the namespace as well as the object');
});

test('env: the allowlist keeps OS facts and drops every interpreter switch', function () {
  const src = {
    SystemRoot: 'C:/Windows',
    TEMP: 'C:/Temp',
    PATH: 'C:/Windows/System32',
    NODE_OPTIONS: '--allow-fs-read=*',
    NODE_PATH: 'C:/evil',
    AWS_SECRET_ACCESS_KEY: 'nope',
  };
  const out = buildSandboxEnv({ JRL_SPAWN_MODE: 'supervise' }, src);
  assert.equal(out.SystemRoot, 'C:/Windows');
  assert.equal(out.TEMP, 'C:/Temp');
  assert.equal(out.PATH, 'C:/Windows/System32');
  assert.equal(out.NODE_OPTIONS, undefined, 'NODE_OPTIONS widens fs and preempts the preload');
  assert.equal(out.NODE_PATH, undefined);
  assert.equal(out.AWS_SECRET_ACCESS_KEY, undefined, 'the allowlist is closed, not a denylist');
  assert.equal(out.JRL_SPAWN_MODE, 'supervise');
  for (const k of ENV_NEVER) assert.equal(out[k], undefined, k + ' must never cross the boundary');
});

test('env: a sample cannot smuggle NODE_OPTIONS in through the extra map either', function () {
  const out = buildSandboxEnv({ NODE_OPTIONS: '--import=C:/evil.mjs', SAFE: '1' });
  assert.equal(out.NODE_OPTIONS, undefined);
  assert.equal(out.SAFE, '1');
  assert.equal(buildSandboxEnv({ A: null, B: undefined }).A, undefined);
  assert.ok(ENV_ALLOW.indexOf('NODE_OPTIONS') < 0);
});

test('env: the sample options.env is dropped entirely and replaced by the strategy', function () {
  const cp = makeCp();
  const broker = installChildBroker({ config: { mode: 'supervise' }, cp: cp, nodeBin: NODE_BIN, emit: function () {} });
  cp.spawn('node', ['x.mjs'], { env: { NODE_OPTIONS: '--allow-fs-read=*', KEEP: '1' } });
  const env = cp.calls[0].args[2].env;
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.KEEP, undefined, 'the whole map is replaced, not filtered');
  assert.equal(env.JRL_SPAWN_MODE, 'supervise');
  assert.equal(env.JRL_SPAWN_DEPTH, '1');
  broker.uninstall();
});

test('handshake: only the exact nonce line counts as a pass', function () {
  const nonce = createNonce();
  assert.equal(nonce.length, 32);
  assert.notEqual(createNonce(), nonce);
  assert.equal(isHandshakeLine(HANDSHAKE_PREFIX + nonce, nonce), true);
  assert.equal(isHandshakeLine(HANDSHAKE_PREFIX + nonce + '\n', nonce), true);
  assert.equal(isHandshakeLine(HANDSHAKE_PREFIX + 'FAILED boom', nonce), false);
  assert.equal(isHandshakeLine(HANDSHAKE_PREFIX + nonce, 'other'), false);
  assert.equal(isHandshakeLine('hello', nonce), false);
  assert.equal(isHandshakeLine('', nonce), false);
  assert.equal(isHandshakeLine(null, nonce), false);
});

test('handshake: waitForHandshake resolves ok on the right line and releases the pipe', async function () {
  const nonce = 'abc123';
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stderr.resume = function () { child.stderr.resumed = true; };
  child.killed = false;
  child.kill = function () { child.killed = true; };
  const p = waitForHandshake(child, nonce, 1000);
  child.stderr.emit('data', '[jrl-handshake] abc123\nsome later stderr output\n');
  const r = await p;
  assert.equal(r.ok, true);
  assert.equal(child.killed, false, 'a successful handshake must not kill the child');
  assert.equal(child.stderr.resumed, true, 'the pipe is released so the child cannot block on write');
});

test('handshake: a wrong nonce, a silent preload, and a missing pipe all end the child', async function () {
  function makeChild() {
    const c = new EventEmitter();
    c.stderr = new EventEmitter();
    c.stderr.resume = function () {};
    c.killed = false;
    c.kill = function () { c.killed = true; };
    return c;
  }
  const c1 = makeChild();
  const p1 = waitForHandshake(c1, 'want', 1000);
  c1.stderr.emit('data', '[jrl-handshake] other\n');
  assert.equal((await p1).reason, 'nonce_mismatch');
  assert.equal(c1.killed, true);

  // 静默的 preload：装 hook 的代码被 try/catch 吞掉，子进程照常跑但零边界。
  // 这是三种失败模式里唯一危险的那种，握手就是为它存在的。
  const c2 = makeChild();
  assert.equal((await waitForHandshake(c2, 'want', 20)).reason, 'timeout');
  assert.equal(c2.killed, true, 'a silent preload must be killed, not trusted');

  const c3 = new EventEmitter();
  c3.kill = function () {};
  assert.equal((await waitForHandshake(c3, 'want', 20)).reason, 'no_stderr_pipe');

  const c4 = makeChild();
  const p4 = waitForHandshake(c4, 'want', 1000);
  c4.emit('exit', 0);
  assert.equal((await p4).reason, 'exited_before_handshake');

  const c5 = makeChild();
  assert.equal((await waitForHandshake(c5, '', 20)).reason, 'no_nonce');
});

test('handshake: an oversized unparseable line fails fast instead of buffering forever', async function () {
  const c = new EventEmitter();
  c.stderr = new EventEmitter();
  c.stderr.resume = function () {};
  c.killed = false;
  c.kill = function () { c.killed = true; };
  const p = waitForHandshake(c, 'want', 5000);
  c.stderr.emit('data', 'x'.repeat(600));
  assert.equal((await p).reason, 'nonce_mismatch');
  assert.equal(c.killed, true);
});

test('handshake: a failing handshake is audited and counted, and never changes the return value', async function () {
  const cp = makeCp();
  const audit = makeAudit();
  const broker = installChildBroker({
    config: { mode: 'supervise', handshakeTimeoutMs: 20 },
    cp: cp,
    nodeBin: NODE_BIN,
    preloadUrl: 'file:///C:/fake/preload.mjs',
    emit: audit.emit,
  });
  assert.equal(broker.handshakeEnabled, true);
  // makeCp 的返回值没有 stderr，握手会以 no_stderr_pipe 结束 —— 正是「子进程已起、边界没装」那种情形。
  const child = cp.spawn('node', ['x.mjs']);
  assert.ok(child, 'spawn still returns the child handle; the kill happens asynchronously');
  await new Promise(function (r) { setTimeout(r, 60); });
  assert.equal(broker.stats.handshakeFailures, 1);
  assert.equal(broker.stats.handshakes, 0);
  const ev = audit.events.filter(function (e) { return e.op === 'handshake'; })[0];
  assert.ok(ev, 'a failed handshake must leave an audit trail');
  assert.equal(ev.action, 'blocked');
  assert.equal(ev.details.reason, 'handshake_timeout');
  broker.uninstall();
});

test('handshake: with a preload the child stdio is forced to expose stderr', function () {
  const cp = makeCp();
  const broker = installChildBroker({
    config: { mode: 'supervise' },
    cp: cp,
    nodeBin: NODE_BIN,
    preloadUrl: defaultPreloadUrl(),
    emit: function () {},
  });
  cp.spawn('node', ['x.mjs'], { stdio: ['pipe', 'inherit', 'inherit'] });
  const opts = cp.calls[0].args[2];
  assert.deepEqual(opts.stdio, ['ignore', 'inherit', 'pipe'], 'stdin is never handed over, stderr is broker-owned');
  assert.ok(preloadPathFromUrl(defaultPreloadUrl()).endsWith('preload.mjs'));
  broker.uninstall();
});

test('handshake: without a preload nothing is claimed and nothing is killed', async function () {
  const cp = makeCp();
  const broker = installChildBroker({ config: { mode: 'supervise' }, cp: cp, nodeBin: NODE_BIN, emit: function () {} });
  assert.equal(broker.handshakeEnabled, false);
  assert.equal(broker.preloadUrl, '');
  const child = cp.spawn('node', ['x.mjs']);
  await new Promise(function (r) { setTimeout(r, 20); });
  assert.equal(broker.stats.handshakeFailures, 0);
  assert.equal(child.killed, undefined, 'no preload means no handshake, so no kill');
  broker.uninstall();
});

test('handshake: fork also carries the preload, while ipc keeps its stdio slot', function () {
  const cp = makeCp();
  const broker = installChildBroker({
    config: { mode: 'supervise', maxDepth: 2 },
    cp: cp,
    nodeBin: NODE_BIN,
    preloadUrl: 'file:///C:/fake/preload.mjs',
    emit: function () {},
  });
  cp.fork('C:/s/child.mjs');
  const opts = cp.calls[0].args[2];
  assert.deepEqual(opts.stdio, ['ignore', 'ignore', 'ignore', 'ipc'], 'ipc wins over the handshake pipe');
  assert.equal(opts.execArgv[0], '--permission');
  assert.ok(opts.execArgv.indexOf('--import') >= 0, 'fork still carries the preload');
  broker.uninstall();
});
