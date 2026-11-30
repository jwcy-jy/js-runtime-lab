// Child-process preload (v2.0.0)
//
// 这个文件只在一件事上存在：让「受监督的子进程」和它的父进程跑在同一套边界里。
// 没有它，broker 拼出来的 argv 只是「看起来受控」——孙进程既不在 net observer 下，
// 也不在 broker 下，而 trace 里完全看不出来（子进程正常启动、正常退出、零事件）。
//
// 三个必须记住的实测结论：
//  1. --import 的失败模式有三种：文件不存在（ERR_MODULE_NOT_FOUND，吵）、preload 自己抛
//     （崩溃，吵）、preload 内部 try/catch 吞掉（子进程照常运行、零 hook，静默）。
//     握手只对第三种有意义 —— 那是它存在的唯一理由。
//  2. NODE_OPTIONS=--import=<evil> 会抢在本文件之前执行，所以父进程必须清洗 env，
//     否则这一层等于白装（实测输出 [EVIL] 在 [preload] 之前）。
//  3. 握手只写一行就返回，不监听、不阻塞：本文件跑完就把控制权交回给 Node。
//
// 边界诚实说明：这里装上的 hook 只负责「拦住」，不负责「记录」。孙进程的 net / spawn
// 事件不会合并进父进程的 events.jsonl（合并需要一条 IPC 通道，不在 v2.0.0 范围内）。
// 也就是说：grandchild 的拒绝是真的，grandchild 的观测是空的。

import { installNetObserver } from '../../net-observer/src/index.mjs';
import { installChildBroker, buildSandboxEnv } from './index.mjs';

const NONCE = String(process.env.JRL_SPAWN_NONCE || '');
const HANDSHAKE_PREFIX = '[jrl-handshake] ';

function writeHandshake(line) {
  if (!NONCE) return;
  try { process.stderr.write(HANDSHAKE_PREFIX + line + '\n'); } catch (_) {}
}

// '0' / 'false' / 'off' → 全关；空 → 全开；其余按逗号列表。与 child.mjs 同一套词表。
function parseNativeSwitch(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!s) return true;
  if (s === '0' || s === 'false' || s === 'off' || s === 'none') return false;
  if (s === '1' || s === 'true' || s === 'all') return true;
  const list = s.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  return list.length ? list : true;
}

function splitList(name) {
  return String(process.env[name] || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
}

const NET_CONFIG = {
  mode: process.env.JRL_NET_MODE || 'off',
  passthrough: process.env.JRL_NET_PASSTHROUGH === '1',
  allowHosts: splitList('JRL_NET_ALLOW_HOSTS'),
  maxRequests: Number(process.env.JRL_NET_MAX_REQUESTS || 200),
  maxBodyBytes: Number(process.env.JRL_NET_MAX_BODY_BYTES || 2048),
  sensitiveKeys: splitList('JRL_NET_SENSITIVE'),
  allowLoopback: process.env.JRL_NET_ALLOW_LOOPBACK !== '0',
  native: parseNativeSwitch(process.env.JRL_NET_NATIVE),
};

const SPAWN_CONFIG = {
  mode: String(process.env.JRL_SPAWN_MODE || 'deny').trim().toLowerCase() === 'supervise' ? 'supervise' : 'deny',
  maxDepth: Number(process.env.JRL_SPAWN_MAX_DEPTH || 1),
  maxSpawns: Number(process.env.JRL_SPAWN_MAX_SPAWNS || 4),
  allowNode: process.env.JRL_SPAWN_ALLOW_NODE !== '0',
  handshakeTimeoutMs: Number(process.env.JRL_SPAWN_HANDSHAKE_TIMEOUT_MS || 2000),
};

const DEPTH = Number(process.env.JRL_SPAWN_DEPTH || 0);

function main() {
  // 审计汇是空的：见文件头的边界说明 —— 这一层只拦不记。
  const silent = function () {};
  installNetObserver({
    config: NET_CONFIG,
    emit: silent,
    log: function (line) { try { process.stderr.write('[preload] ' + line + '\n'); } catch (_) {} },
  });
  installChildBroker({
    config: SPAWN_CONFIG,
    depth: DEPTH,
    nodeBin: process.execPath,
    readPaths: splitList('JRL_SPAWN_READ_PATHS'),
    writePaths: splitList('JRL_SPAWN_WRITE_PATHS'),
    permissionModel: process.env.JRL_PERMISSION_MODEL !== '0',
    emit: silent,
    log: silent,
  });
  writeHandshake(NONCE);
}

try {
  main();
} catch (e) {
  // 装不上就写误差行：broker 只认完全一致的 nonce，所以这一行等价于「握手失败」，
  // 子进程会被立刻杀掉。宁可杀死也不能留一个「跑着但没有边界」的进程。
  try { process.stderr.write(HANDSHAKE_PREFIX + 'FAILED ' + ((e && e.message) || String(e)) + '\n'); } catch (_) {}
}