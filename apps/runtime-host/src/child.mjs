// js-runtime-lab 子进程引导：加载 Proxy Observer，patch globalThis，执行样本，
// 把 trace 事件与最终结果以 JSONL 写到 stdout。debug 日志走 stderr。

import { pathToFileURL } from 'node:url';
import { installNetObserver } from '../../../packages/net-observer/src/index.mjs';
import { installChildBroker, defaultPreloadUrl } from '../../../packages/child-broker/src/index.mjs';

// 孙进程的 preload 与本文件同仓：broker 会用 --import 把它塞进下一代的 argv。
// 路径在这里解析一次，子进程里只做 URL 拼接（preload.mjs 自己 import net-observer）。
const PRELOAD_URL = defaultPreloadUrl();
const SAMPLE = process.env.JRL_SAMPLE;
const ENV_VERSION = process.env.JRL_ENV_VERSION || 'v2';
const PROXY_OBSERVER = process.env.JRL_PROXY_OBSERVER;
const MAX_EVENTS = Number(process.env.JRL_MAX_EVENTS || 10000);
// 单条事件的字节上限：父进程事后也会丢超限事件，但那时它已经写进 stdout 了，
// 白占一轮内存与 IO。这里前置钳制，和父进程用的同一个数（trace.maxEventBytes）。
const MAX_EVENT_BYTES = Number(process.env.JRL_MAX_EVENT_BYTES || 4096);
// P2 网络观测：默认 observe（记录 + 合成响应，不发真包），绝不默认 block。
const NET_CONFIG = {
  mode: process.env.JRL_NET_MODE || 'off',
  passthrough: process.env.JRL_NET_PASSTHROUGH === '1',
  allowHosts: String(process.env.JRL_NET_ALLOW_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean),
  maxRequests: Number(process.env.JRL_NET_MAX_REQUESTS || 200),
  maxBodyBytes: Number(process.env.JRL_NET_MAX_BODY_BYTES || 2048),
  sensitiveKeys: String(process.env.JRL_NET_SENSITIVE || '').split(',').map((s) => s.trim()).filter(Boolean),
  // 回环默认放行（它不出机器），只有 IP 字面量之类真外联才走白名单。
  allowLoopback: process.env.JRL_NET_ALLOW_LOOPBACK !== '0',
  // 原生模块出口开关：JRL_NET_NATIVE=0 关掉全部，=net,http,dns 只挂这几个。默认全挂。
  native: parseNativeSwitch(process.env.JRL_NET_NATIVE),
};

// '0' / 'false' / 'off' → 全关；空 → 全开（true）；其余按逗号列表。
function parseNativeSwitch(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!s) return true;
  if (s === '0' || s === 'false' || s === 'off' || s === 'none') return false;
  if (s === '1' || s === 'true' || s === 'all') return true;
  const list = s.split(',').map((x) => x.trim()).filter(Boolean);
  return list.length ? list : true;
}

// v2.0.0 子进程策略：父进程已经把 config.spawn 翻译成这几个变量。
// mode 只认 deny / supervise，认不出一律当 deny（安全侧唯一正确的兜底方向）。
const SPAWN_CONFIG = {
  mode: String(process.env.JRL_SPAWN_MODE || 'deny').trim().toLowerCase() === 'supervise' ? 'supervise' : 'deny',
  maxDepth: Number(process.env.JRL_SPAWN_MAX_DEPTH || 1),
  maxSpawns: Number(process.env.JRL_SPAWN_MAX_SPAWNS || 4),
  allowNode: process.env.JRL_SPAWN_ALLOW_NODE !== '0',
  handshakeTimeoutMs: Number(process.env.JRL_SPAWN_HANDSHAKE_TIMEOUT_MS || 2000),
};
const SPAWN_DEPTH = Number(process.env.JRL_SPAWN_DEPTH || 0);
const SPAWN_READ_PATHS = String(process.env.JRL_SPAWN_READ_PATHS || '').split(',').map((s) => s.trim()).filter(Boolean);
const SPAWN_WRITE_PATHS = String(process.env.JRL_SPAWN_WRITE_PATHS || '').split(',').map((s) => s.trim()).filter(Boolean);

let netObs = null;
let broker = null;

function debug(...a) { console.error('[child]', ...a); }

function out(obj) {
  const line = JSON.stringify(obj);
  // 超限事件不写出去，只留一条可数的丢弃记录：静默丢会让「事件变少」看起来像样本没动。
  if (line.length > MAX_EVENT_BYTES) {
    process.stdout.write(JSON.stringify({
      __oversize__: true,
      type: obj && obj.type,
      target: obj && obj.target,
      property: obj && obj.property,
      bytes: line.length,
    }) + '\n');
    return;
  }
  process.stdout.write(line + '\n');
}

async function main() {
  const started = Date.now();
  try {
    if (!SAMPLE) throw new Error('JRL_SAMPLE not set');
    const { createObserver } = await import(pathToFileURL(PROXY_OBSERVER).href);
    let count = 0;
    let truncated = false;
    const observer = createObserver({
      envVersion: ENV_VERSION,
      category: ENV_VERSION,
      onEvent(ev) {
        if (count >= MAX_EVENTS) { truncated = true; return; }
        count++;
        out(ev);
      },
    });
    observer.globalThisPatch();

    netObs = installNetObserver({
      config: NET_CONFIG,
      emit: (target, property, type, status, details) => observer.emit(target, property, type, status, details),
      log: (line) => console.error(line),
    });
    if (netObs.installed) debug('net observer installed, mode=' + netObs.mode);

    // 必须在 import(SAMPLE) 之前装：syncBuiltinESMExports() 能修命名空间快照，
    // 修不了样本自己 `const { spawn } = cp` 做的值捕获 —— 顺序反了就是假性通过。
    broker = installChildBroker({
      config: SPAWN_CONFIG,
      depth: SPAWN_DEPTH,
      nodeBin: process.execPath,
      readPaths: SPAWN_READ_PATHS,
      writePaths: SPAWN_WRITE_PATHS,
      permissionModel: process.env.JRL_PERMISSION_MODEL !== '0',
      // 传了 preload 才有握手可言。不传的话 broker 会把每个孙进程当成
      // 「跑着但没边界」，而这里连发现它的手段都没有。
      preloadUrl: PRELOAD_URL,
      // 审计与 net 事件走同一个 observer，保证两者落在同一份 events.jsonl 里。
      emit: (target, property, type, status, details) => observer.emit(target, property, type, status, details),
      log: (line) => console.error(line),
    });
    debug('child broker installed, mode=' + broker.mode);
    // preload 与握手已接线，但「能不能起来」这一层仍由外层 permission model 决定：
    // process.permission 在没开 --permission 时是 undefined，所以先判存在再问。
    // 不开 --allow-child-process 时 broker 会放行、Node 会以 ERR_ACCESS_DENIED 挡住，
    // 那个错误来自宿主配置而不是样本行为 —— 必须说出来，否则会被当成沙箱故障排查。
    if (broker.mode === 'supervise') {
      const canSpawn = !!(process.permission && process.permission.has && process.permission.has('child'));
      if (!canSpawn) {
        debug('WARNING: this process has no child-process permission, so supervise cannot start anything; set runtime.allowChildProcess=true');
      }
      if (!broker.handshakeEnabled) {
        debug('WARNING: no preload is wired, so no handshake happens; grandchildren would run outside every hook');
      }
    }

    const mod = await import(pathToFileURL(SAMPLE).href);
    let result;
    if (typeof mod.default === 'function') {
      result = await mod.default(observer.scope);
    } else {
      // 副作用脚本：执行结束即完成
      result = undefined;
    }

    const finished = Date.now();
    const final = {
      __result__: true,
      status: 'completed',
      duration_ms: finished - started,
      total_events: count,
      truncated,
      result: result === undefined ? null : result,
      net: netObs ? netObs.stats : null,
      spawn: broker ? broker.stats : null,
    };
    out(final);
  } catch (e) {
    debug('error', e && e.message);
    const final = {
      __result__: true,
      status: 'failed',
      duration_ms: Date.now() - started,
      total_events: 0,
      truncated: false,
      error: (e && e.message) || String(e),
      stack: (e && e.stack) || null,
      net: netObs ? netObs.stats : null,
      spawn: broker ? broker.stats : null,
    };
    out(final);
    process.exitCode = 1;
  }
}

main();

