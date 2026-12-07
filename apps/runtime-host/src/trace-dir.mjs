// trace 目录的原子发布与残留清理。
//
// 为什么需要这一层：runTask 过去先把 traceDir mkdir 出来，再往里逐个写
// events.jsonl / summary.json / result.json。目录一存在，下游（trace-analyzer、
// check-expectations --traces、任何按目录名遍历 traces/ 的东西）就认为这是一份
// trace —— 于是"跑到一半抛错"留下的空目录会被读成"样本什么都没干"。
// traces/one-spawn-probe-1795948168064 与 ...182355 就是这么来的（两个空目录）。
//
// 现在的约定：写入目标是 <traceDir>.partial，三份文件全部写完才 rename 成
// 最终名字。"目录存在"因此等价于"三件套齐全"，不需要下游再逐份判存在。
//
// 关于 .gitignore：不需要为 .partial 单独加规则 —— 它是 traceDir 的兄弟目录，
// 而 traceDir 一定在 traces/ 之下，traces/ 整条已被忽略。加一条 traces/*.partial/
// 只会让人以为它在别处也可能出现。

import { rm, rename, readdir, stat } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import path from 'node:path';

export const STAGING_SUFFIX = '.partial';

/** 某个 trace 目录的暂存兄弟目录。 */
export function stagingDirFor(traceDir) {
  return String(traceDir) + STAGING_SUFFIX;
}

/** 把写满的暂存目录发布成最终 trace 目录。 */
export async function publishStaging(staging, traceDir) {
  try {
    await rename(staging, traceDir);
    return traceDir;
  } catch (e) {
    // POSIX 的 rename 能覆盖空目录，Windows 的 MoveFileEx 不能覆盖任何已存在的
    // 目标；被覆盖的目标非空时 POSIX 报 ENOTEMPTY。三种情况都退化成"先删再改名"。
    // 这一步不是原子的 —— 但它只在重跑同一个 traceDir 时发生，而那一刻本来就没有
    // 读者该看到旧内容（D-11：整文件覆写，不留上一轮的数）。
    const retryable = ['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'ENOTDIR'];
    if (!retryable.includes(e && e.code)) throw e;
  }
  await rm(traceDir, { recursive: true, force: true });
  await rename(staging, traceDir);
  return traceDir;
}

/** 丢弃暂存目录（失败路径与信号路径共用）。不存在时静默。 */
export async function discardStaging(staging) {
  try {
    await rm(staging, { recursive: true, force: true });
  } catch (_) {
    // 清理失败不该盖掉真正的原因：调用方拿到的是原始错误。
  }
}

/**
 * 清掉 traces/ 里上次进程被杀留下的 .partial 目录。
 *
 * 默认只动一分钟以前的东西：并发的另一个 run-one（p01 那种 4 路并发）可能正
 * 在写自己的暂存目录，年龄门槛让"刚建出来的"一律放过。
 *
 * @returns {Promise<string[]>} 被删掉的目录名
 */
export async function sweepStaleStaging(root, opts = {}) {
  const minAgeMs = opts.minAgeMs === undefined ? 60000 : opts.minAgeMs;
  const now = opts.now === undefined ? Date.now() : opts.now;
  const removed = [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (_) {
    return removed; // traces/ 还没建出来，没什么可清
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith(STAGING_SUFFIX)) continue;
    const full = path.join(root, entry.name);
    let info;
    try { info = await stat(full); } catch (_) { continue; }
    if (now - info.mtimeMs < minAgeMs) continue;
    await discardStaging(full);
    removed.push(entry.name);
  }
  return removed;
}

/**
 * Ctrl-C / kill 时清掉自己的暂存目录，然后按信号语义退出。
 *
 * 不做这一步，SIGINT 会在磁盘上留下一个 .partial —— 它不会被误读成 trace
 * （名字不同），但会一直堆着，且没人知道它属于哪次中断。
 *
 * @returns {() => void} 卸载函数（正常结束时调用，避免监听器泄漏）
 */
export function installStagingGuard(staging, opts = {}) {
  const exit = opts.exit || ((code) => process.exit(code));
  const onInt = () => {
    try { rmSync(staging, { recursive: true, force: true }); } catch (_) {}
    exit(130);
  };
  const onTerm = () => {
    try { rmSync(staging, { recursive: true, force: true }); } catch (_) {}
    exit(143);
  };
  process.once('SIGINT', onInt);
  process.once('SIGTERM', onTerm);
  return () => {
    process.removeListener('SIGINT', onInt);
    process.removeListener('SIGTERM', onTerm);
  };
}
