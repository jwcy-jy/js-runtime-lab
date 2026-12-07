// Linux provider（bwrap）的回归护栏。
//
// Windows 那套 Job Object 的约束写在 runner.mjs 的文件头里，靠 CI 的 windows 两格兜。
// 这里管的是另一半：命名空间真的建起来了、可写面只有 trace 目录、网络默认整段切断。
// 前三组是纯函数契约，任何平台都跑；后两组要真建命名空间，没有 bwrap 就 skip ——
// skip 不是通过，它只是说明这一次没测。

import { test } from 'node:test';
import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import { probeSandbox, platformSupport } from '../../apps/runtime-host/src/sandbox/runner.mjs';
import { probeBwrap, bwrapArgv, runInBwrap } from '../../apps/runtime-host/src/sandbox/bwrap.mjs';

test('provider：probeSandbox 说的是这一次由谁执行，不是一个恒真的对象', async () => {
  const s = await probeSandbox();
  // 对象当布尔用是 ubuntu CI 连红两轮的成因：{available:false} 仍然是真值。
  assert.equal(typeof s.available, 'boolean', 'available 必须是布尔，不能是 {available} 这个对象本身');
  assert.ok(['job-object', 'bwrap', 'none'].includes(s.provider), 'provider 只能是三值之一，实际 ' + s.provider);
  if (!s.available) assert.ok(typeof s.reason === 'string' && s.reason.length > 0, '不可用时必须给出原因，否则读的人只能猜');
  if (s.provider === 'none') assert.equal(s.available, false, '没有 provider 却报可用，就是静默降级');
});

test('platformSupport：只认 win32 与 linux，别的一律没有 provider', () => {
  // 「这个平台没有这条路」与「这条路在、工具没装」是两件事。只报 available 时
  // 两种情况的输出一模一样，读的人只能猜是换机器还是装包（见 docs/platforms.md）。
  assert.equal(platformSupport('win32'), true);
  assert.equal(platformSupport('linux'), true);
  for (const p of ['darwin', 'freebsd', 'openbsd', 'aix', 'sunos', 'android']) {
    assert.equal(platformSupport(p), false, p + ' 没有 provider，不该被报成 supported');
  }
});

test('probeSandbox 一定带 supported，且与平台判定一致', async () => {
  const s = await probeSandbox();
  assert.equal(typeof s.supported, 'boolean', 'probeSandbox 必须说清这个平台有没有 provider');
  assert.equal(s.supported, platformSupport(process.platform));
  if (!s.supported) {
    assert.equal(s.available, false, '没有 provider 的平台不可能 available');
    assert.match(s.reason, /not supported/);
    assert.match(s.reason, /docs\/platforms\.md/, '不可支持时要把人指到平台说明，而不是让他猜');
  }
  if (s.supported && !s.available) {
    // 支持的平台上失败，原因必须是"缺什么"，不能混进"平台不支持"那句话
    assert.doesNotMatch(s.reason, /not supported/);
  }
});

test('argv：--ro-bind / / 必须排在 --bind traceDir 之前', () => {
  const traceDir = '/home/someone/jrl/traces/one-x-1';
  const { args } = bwrapArgv({ node: '/usr/bin/node', args: ['s.mjs'], traceDir });
  const ro = args.indexOf('--ro-bind');
  const bind = args.indexOf('--bind');
  assert.ok(ro >= 0, 'argv 里必须有 --ro-bind');
  assert.ok(bind >= 0, 'argv 里必须有可写的 trace 挂载');
  // 反过来，只读根会盖掉可写挂载，样本连 summary.json 都写不出来，
  // 而失败会以 EROFS 的形式出现在样本自己的日志里，看起来像样本的问题。
  assert.ok(ro < bind, '--bind 排到了 --ro-bind 前面：可写挂载会被只读根盖掉');
  assert.deepEqual(args.slice(bind + 1, bind + 3), [traceDir, traceDir], '源与目标必须是同一个路径');
});

test('isolation：四个面各自说清由谁保证，拿不到限额就写 unsupported', () => {
  const noCap = bwrapArgv({ node: 'n', args: [], traceDir: '/t', netMode: 'off', memoryScope: false, memoryLimitMb: 512 });
  assert.deepEqual(Object.keys(noCap.isolation).sort(), ['memory', 'net', 'pid', 'write'], '少一个键会被读成那一面没考虑过');
  assert.equal(noCap.isolation.memory, 'unsupported', '没有 cgroup 时不许自称已限制');
  assert.equal(noCap.isolation.net, 'namespace');
  assert.equal(noCap.isolation.write, 'ro-bind');
  assert.equal(noCap.isolation.pid, 'namespace');
  const withCap = bwrapArgv({ node: 'n', args: [], traceDir: '/t', netMode: 'on', memoryScope: true, memoryLimitMb: 256 });
  assert.equal(withCap.isolation.memory, 'systemd-scope');
  assert.equal(withCap.isolation.net, 'hooks-only', '网没切断时只能说有钩子，写成 namespace 就是虚报');
});

test('argv：限额包住 bwrap，而不是被 bwrap 包住', () => {
  const plain = bwrapArgv({ node: 'n', args: [], memoryScope: false });
  assert.equal(plain.command, 'bwrap', '没有限额时不该套一层 systemd-run');
  const capped = bwrapArgv({ node: 'n', args: [], memoryScope: true, memoryLimitMb: 128, activeProcessLimit: 8 });
  assert.equal(capped.command, 'systemd-run');
  assert.ok(capped.args.includes('MemoryMax=128M'), 'MemoryMax 必须是 scope 自己的参数');
  assert.ok(capped.args.includes('MemorySwapMax=0'), '不关 swap，内存上限会被 swap 兜住而形同虚设');
  assert.ok(capped.args.includes('TasksMax=8'));
  // 顺序错了的话，bwrap exec 之后子进程就跳出 cgroup：限额看着配了，实际没管住。
  const dd = capped.args.indexOf('--');
  assert.ok(dd >= 0, 'systemd-run 与要执行的命令之间必须有 --');
  assert.equal(capped.args[dd + 1], 'bwrap', '被 systemd-run 执行的那个程序必须是 bwrap');
});

test('端到端：命名空间里写 traceDir 之外的地方会被内核拒绝', async (t) => {
  const avail = await probeBwrap();
  if (!avail.available) { t.skip('bwrap unavailable here: ' + avail.reason); return; }
  const target = path.join(os.homedir(), 'jrl-escape-' + process.pid + '.txt');
  const script = "import { writeFile } from 'node:fs/promises';"
    + "try { await writeFile(process.argv[1], 'x'); console.log('WROTE'); }"
    + "catch (e) { console.log('BLOCKED', e.code); process.exit(7); }";
  const r = await runInBwrap({
    node: process.execPath,
    args: ['--input-type=module', '-e', script, target],
    timeoutMs: 25000,
    netMode: 'off',
  });
  assert.equal(r.sandbox, 'bwrap', '信封必须说明这一次是谁执行的');
  assert.equal(r.exitCode, 7, '样本应当被拦住并自行退出 7；stdout=' + r.stdout + ' stderr=' + r.stderr);
  assert.match(r.stdout, /BLOCKED (EROFS|EACCES|EPERM)/, '被拦住的原因要能被读出来，实际 stdout=' + r.stdout);
});

test('端到端：net.mode=off 时命名空间里连不出去', async (t) => {
  const avail = await probeBwrap();
  if (!avail.available) { t.skip('bwrap unavailable here: ' + avail.reason); return; }
  const script = "try { const r = await fetch('https://registry.npmjs.org/-/ping'); console.log('REACHED', r.status); }"
    + " catch (e) { console.log('NET_FAIL', (e.cause && e.cause.code) || e.code || e.message); process.exit(8); }";
  const r = await runInBwrap({
    node: process.execPath,
    args: ['--input-type=module', '-e', script],
    timeoutMs: 30000,
    netMode: 'off',
  });
  assert.equal(r.exitCode, 8, 'net.mode=off 下不该连得出去；stdout=' + r.stdout + ' stderr=' + r.stderr);
  assert.match(r.stdout, /NET_FAIL/);
});
