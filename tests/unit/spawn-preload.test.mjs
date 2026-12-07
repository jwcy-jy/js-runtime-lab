// End-to-end tests for the supervised child path (v2.0.0).
// 与 child-broker.test.mjs 的分工：那边用注入的假 cp 断言「broker 会怎么调」，
// 这边起真子进程断言「装完 hook 之后真的会握手」。握手这件事假对象验不出来。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  createNonce,
  defaultPreloadUrl,
  preloadPathFromUrl,
  waitForHandshake,
  buildSandboxEnv,
} from '../../packages/child-broker/src/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const FIX = path.join(HERE, '..', 'fixtures', 'preload');
const CHILD = path.join(FIX, 'sample-child.mjs');
const SILENT = path.join(FIX, 'silent-preload.mjs');
const EGRESS = path.join(FIX, 'egress-child.mjs');
const LINGER = path.join(FIX, 'linger-child.mjs');
const PRELOAD = preloadPathFromUrl(defaultPreloadUrl());

// preload.mjs 自己 import 了 ../../net-observer/src/index.mjs，所以子进程的读权限必须覆盖
// 整个仓库 —— 只放 preload 所在目录的话，import 会以 ERR_ACCESS_DENIED 崩在握手之前。
const READ = '--allow-fs-read=' + REPO;

test('preload: the module resolves next to the broker, not to the caller', function () {
  assert.ok(PRELOAD.endsWith('preload.mjs'), 'preload sits beside index.mjs: ' + PRELOAD);
  assert.equal(path.dirname(PRELOAD), path.join(REPO, 'packages', 'child-broker', 'src'));
  assert.equal(preloadPathFromUrl('not a url'), '', 'an unparseable URL degrades instead of throwing');
});

test('preload: a real supervised child performs the nonce handshake', async function () {
  const nonce = createNonce();
  const child = spawnRaw(['--permission', READ, '--import', defaultPreloadUrl(), CHILD], {
    JRL_SPAWN_NONCE: nonce,
    JRL_SPAWN_MODE: 'deny',
  });
  const r = await waitForHandshake(child, nonce, 5000);
  assert.equal(r.ok, true, 'handshake failed: ' + r.reason);
  const out = await exitOf(child);
  assert.equal(out.code, 0, 'the child must exit cleanly after handshaking: ' + out.stderr);
});

test('preload: a silent preload times out instead of quietly passing', async function () {
  // 静默失败必须能被识别。若这里通过，说明握手可以被「什么都不做」骗过。
  // 子进程用 linger-child：普通样本会先退，那样拿到的是 exited_before_handshake，
  // 超时分支根本没被走到 —— 用例会「通过」，但它验的是另一件事。
  const nonce = createNonce();
  const child = spawnRaw(['--permission', READ, '--import', pathToFileURL(SILENT).href, LINGER], {
    JRL_SPAWN_NONCE: nonce,
    JRL_SPAWN_MODE: 'deny',
  });
  const r = await waitForHandshake(child, nonce, 400);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'timeout', 'a silent preload must time out, not pass');
  assert.equal(child.killed, true, 'the handshake failure must kill the child');
  await exitOf(child);
});

test('preload: a missing preload fails loudly rather than silently', async function () {
  // 这条故意不先调 waitForHandshake：它会消费掉第一块 stderr，
  // 崩溃信息就随之消失，用例只能看到「没握手」。要验的是「吵」，就得留住那段文本。
  const child = spawnRaw(['--permission', READ, '--import', pathToFileURL(path.join(FIX, 'nope.mjs')).href, CHILD], {
    JRL_SPAWN_NONCE: createNonce(),
  });
  const out = await exitOf(child);
  assert.notEqual(out.code, 0, 'a broken preload must not look like a successful run');
  assert.ok(out.stderr.indexOf('ERR_MODULE_NOT_FOUND') >= 0, out.stderr.slice(0, 400));
  assert.equal(out.stderr.indexOf('[jrl-handshake]'), -1, 'a broken preload cannot handshake');
});

test('preload: the child really carries the net policy that was injected', async function () {
  const nonce = createNonce();
  const child = spawnRaw(['--permission', READ, '--import', defaultPreloadUrl(), EGRESS], {
    JRL_SPAWN_NONCE: nonce,
    JRL_SPAWN_MODE: 'deny',
    JRL_NET_MODE: 'block',
    JRL_NET_NATIVE: 'all',
    JRL_NET_ALLOW_LOOPBACK: '0',
  });
  const r = await waitForHandshake(child, nonce, 5000);
  assert.equal(r.ok, true, 'handshake failed: ' + r.reason);
  const out = await exitOf(child);
  assert.ok(out.stderr.indexOf('EGRESS_BLOCKED') >= 0, 'the grandchild must inherit the block policy: ' + out.stderr);
  assert.ok(out.stderr.indexOf('JRL_NET_BLOCKED') >= 0, out.stderr.slice(0, 400));
});

test('preload: observe mode lets the same child through instead of blocking it', async function () {
  // 对照组：同一个脚本、同一套 argv，只把 JRL_NET_MODE 从 block 改回 observe。
  // 没有这一条，EGRESS_BLOCKED 也可能只是「代码写错了」。
  const nonce = createNonce();
  const child = spawnRaw(['--permission', READ, '--import', defaultPreloadUrl(), EGRESS], {
    JRL_SPAWN_NONCE: nonce,
    JRL_SPAWN_MODE: 'deny',
    JRL_NET_MODE: 'observe',
    JRL_NET_NATIVE: 'all',
    JRL_NET_ALLOW_LOOPBACK: '0',
  });
  const r = await waitForHandshake(child, nonce, 5000);
  assert.equal(r.ok, true, 'handshake failed: ' + r.reason);
  const out = await exitOf(child);
  assert.ok(out.stderr.indexOf('EGRESS_ALLOWED') >= 0, 'observe must not block: ' + out.stderr);
});

test('env: the strategy reaches the child while NODE_OPTIONS never does', function () {
  const env = buildSandboxEnv(
    { JRL_SPAWN_MODE: 'supervise', JRL_SPAWN_DEPTH: '1' },
    { NODE_OPTIONS: '--allow-fs-read=*', PATH: 'C:/bin' },
  );
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.JRL_SPAWN_MODE, 'supervise');
  assert.equal(env.JRL_SPAWN_DEPTH, '1');
  assert.equal(env.PATH, 'C:/bin');
});

// ---------------------------------------------------------------- helpers

// 直接调 node:child_process 的原始入口：这里要验的是 preload 本身，不是 broker。
// 让 broker 自己测自己，握手失败也会「被解释成预期」。
//
// 收集器必须在 spawn 的同一个 tick 挂上，不能等到握手成功再挂。握手行和样本自己
// 的 stderr 可能落在同一个 chunk 里（Linux 上 preload 与样本主体之间没有 I/O 间隔，
// 两次 write 直接并成一次 read）；waitForHandshake 只看首行，剩下的字节随 chunk
// 一起丢掉，随后 exitOf 再挂监听就只能读到空字符串 —— 用例会以
// "the grandchild must inherit the block policy: " 这种「stderr 是空的」形式失败。
// 这不是 flaky 的断言，是「先读后挂」把数据吃了。所以收集器永远在 spawn 处挂。
function spawnRaw(argv, extraEnv) {
  const child = spawn(process.execPath, argv, {
    env: Object.assign({}, process.env, extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const seen = { stdout: '', stderr: '' };
  let settle = function () {};
  let done = false;
  child.collected = new Promise(function (resolve) { settle = resolve; });
  function finish(code) {
    if (done) return;
    done = true;
    settle({ code: code, stdout: seen.stdout, stderr: seen.stderr });
  }
  if (child.stdout) child.stdout.on('data', function (d) { seen.stdout += String(d); });
  if (child.stderr) child.stderr.on('data', function (d) { seen.stderr += String(d); });
  child.on('close', finish);
  child.on('error', function () { finish(null); });
  const t = setTimeout(function () { try { child.kill('SIGKILL'); } catch (_) {} }, 8000);
  if (t && typeof t.unref === 'function') t.unref();
  return child;
}

function exitOf(child) {
  return child.collected;
}
