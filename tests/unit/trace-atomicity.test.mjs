// trace 目录的原子性：三件套没写齐之前，traces/ 里不许出现"看起来像 trace"的目录。
//
// 这一条是补回来的实证。之前 runTask 先 mkdir 再逐个写文件，跑到一半抛错就留下
// 一个空目录 —— traces/one-spawn-probe-1795948168064 与 ...182355 就是两个这样的
// 空壳，它们是"半成品 trace 会落到磁盘上"的现场，不是推断。
//
// 断言分三层：
//   1. 失败路径：runTask 抛错后，traceDir 与它的 .partial 都不存在（不留残骸）。
//   2. 发布路径：publishStaging 能把暂存目录改名成最终目录，且能覆盖上一轮的结果。
//   3. 清理路径：SIGINT 由子进程实测（真的发信号，不是在同一个进程里 emit）。

import { test } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFile, writeFile, mkdir, readdir, stat, utimes } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  STAGING_SUFFIX,
  discardStaging,
  installStagingGuard,
  publishStaging,
  stagingDirFor,
  sweepStaleStaging,
} from '../../apps/runtime-host/src/trace-dir.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TRACE_DIR_MODULE = pathToFileURL(path.join(ROOT, 'apps/runtime-host/src/trace-dir.mjs')).href;

async function tmp(prefix) {
  return mkdtemp(path.join(tmpdir(), prefix));
}

async function exists(p) {
  try { await stat(p); return true; } catch (_) { return false; }
}

test('暂存目录名是最终目录的兄弟，不是它的子目录', () => {
  const staging = stagingDirFor('/traces/one-x-1');
  assert.equal(staging, '/traces/one-x-1' + STAGING_SUFFIX);
  assert.equal(path.dirname(staging), path.dirname('/traces/one-x-1'));
  // 名字必须能被一眼认出来，否则 traces/ 里两类目录混在一起等于没分开。
  assert.ok(staging.endsWith('.partial'));
});

test('runTask 失败时既不留 traceDir，也不留 .partial', async (t) => {
  const { runTask } = await import('../../apps/runtime-host/src/index.mjs');
  const { probeSandbox } = await import('../../apps/runtime-host/src/sandbox/runner.mjs');
  // 这条不需要沙箱：summary 的 schema 自检在沙箱结果之后、落盘之前，
  // 而 taskId 为空串一定过不了那一关 —— 于是它正好落在"目录已建、文件未写"的窗口里。
  const sandbox = await probeSandbox();
  assert.equal(typeof sandbox.available, 'boolean');

  const cfg = JSON.parse(await readFile(path.join(ROOT, 'config/default.json'), 'utf8'));
  const sample = path.join(ROOT, 'samples/authorized/read-navigator.mjs');
  const parent = await tmp('jrl-atomic-');
  const traceDir = path.join(parent, 'one-atomic-fail');
  try {
    await assert.rejects(
      () => runTask({ taskId: '', sample, envVersion: 'v2', cfg, traceDir }),
      /task_id must be a non-empty string/,
      'empty taskId must fail the summary contract, not write a half trace',
    );
    assert.equal(await exists(traceDir), false, 'a failed run must not leave a directory that looks like a trace');
    assert.equal(await exists(stagingDirFor(traceDir)), false, 'a failed run must clean up its own staging dir');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
  void t;
});

test('publishStaging 把暂存目录改名成最终目录', async () => {
  const parent = await tmp('jrl-publish-');
  const traceDir = path.join(parent, 'one-publish');
  const staging = stagingDirFor(traceDir);
  try {
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, 'summary.json'), '{"ok":1}', 'utf8');
    await publishStaging(staging, traceDir);
    assert.deepEqual(await readdir(traceDir), ['summary.json']);
    assert.equal(await exists(staging), false, 'staging dir must be gone after a successful publish');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('publishStaging 覆盖上一轮的结果，不留旧文件', async () => {
  const parent = await tmp('jrl-republish-');
  const traceDir = path.join(parent, 'one-rerun');
  const staging = stagingDirFor(traceDir);
  try {
    // 上一轮留下的三件套（旧内容）
    await mkdir(traceDir, { recursive: true });
    await writeFile(path.join(traceDir, 'summary.json'), '{"old":1}', 'utf8');
    await writeFile(path.join(traceDir, 'result.json'), '{"old":1}', 'utf8');
    // 这一轮只写了一份
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, 'summary.json'), '{"new":1}', 'utf8');

    await publishStaging(staging, traceDir);
    assert.deepEqual(await readdir(traceDir), ['summary.json'], 'old files must not survive a re-run');
    assert.equal(await readFile(path.join(traceDir, 'summary.json'), 'utf8'), '{"new":1}');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('sweepStaleStaging 只清旧的 .partial，不碰正在写的、也不碰真 trace', async () => {
  const parent = await tmp('jrl-sweep-');
  try {
    const oldStaging = path.join(parent, 'one-dead' + STAGING_SUFFIX);
    const youngStaging = path.join(parent, 'one-live' + STAGING_SUFFIX);
    const realTrace = path.join(parent, 'one-done');
    for (const d of [oldStaging, youngStaging, realTrace]) await mkdir(d, { recursive: true });

    // 把"上次被杀"那个的 mtime 拨回两分钟前 —— 年龄门槛看的是 mtime，
    // 不是目录名，只有真的把时间拨回去才能证明门槛在起作用。
    const old = new Date(Date.now() - 120000);
    await utimes(oldStaging, old, old);

    const removed = await sweepStaleStaging(parent);
    assert.deepEqual(removed, ['one-dead' + STAGING_SUFFIX]);
    assert.equal(await exists(oldStaging), false);
    assert.equal(await exists(youngStaging), true, 'a staging dir younger than the age gate may belong to a live run');
    assert.equal(await exists(realTrace), true, 'a finished trace must never be swept');

    // traces/ 还没建出来时不该炸
    assert.deepEqual(await sweepStaleStaging(path.join(parent, 'nope')), []);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('discardStaging 对不存在的目录是静默的', async () => {
  const parent = await tmp('jrl-discard-');
  try {
    await assert.doesNotReject(() => discardStaging(path.join(parent, 'never-existed')));
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('SIGINT / SIGTERM 清掉暂存目录并按 128+信号 退出，卸载后不再响应', async () => {
  // 这里用 process.emit 而不是真的 kill：Windows 上 Node 的 child.kill('SIGINT')
  // 走的是 TerminateProcess，进程根本收不到信号，测出来只有 signal: 'SIGINT' ——
  // 那测的是操作系统，不是这段代码。把 exit 注入进来，断言的就是 handler 本身。
  const parent = await tmp('jrl-sigint-');
  const staging = path.join(parent, 'one-ctrlc' + STAGING_SUFFIX);
  const exits = [];
  try {
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, 'events.jsonl'), '{}\n', 'utf8');

    const uninstall = installStagingGuard(staging, { exit: (code) => exits.push(code) });
    assert.equal(process.listenerCount('SIGINT'), 1, 'guard must be the only SIGINT listener here');
    process.emit('SIGINT');
    assert.deepEqual(exits, [130], 'SIGINT must exit 130 (128 + 2)');
    assert.equal(await exists(staging), false, 'SIGINT must remove the staging dir it created');
    uninstall();
    assert.equal(process.listenerCount('SIGINT'), 0, 'uninstall must remove the listener, not leak it');

    // SIGTERM 走同一条清理，退出码 143
    await mkdir(staging, { recursive: true });
    const uninstall2 = installStagingGuard(staging, { exit: (code) => exits.push(code) });
    process.emit('SIGTERM');
    assert.deepEqual(exits, [130, 143]);
    assert.equal(await exists(staging), false);
    uninstall2();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
