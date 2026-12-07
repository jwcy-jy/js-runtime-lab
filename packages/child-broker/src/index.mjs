// Child-process broker (v2.0.0)
//
// 为什么是「接管」而不是「拦住」：
// Node 22 的 permission model 只有 --allow-child-process 这个全开/全关的开关，没有
// 给子进程出口做策略的接口。一旦放开，样本就能自己拼 argv ——
//   spawn(process.execPath, ['--allow-fs-read=*'])
// 实测能读遍 C:/Windows。所以控制面必须收走：argv 由 broker 构造，
// 样本只能提供「目标 + 参数」，提供不了「标志位」。
//
// 四条不变式（见 docs/DESIGN-v2.0.0.md）：
//   I1 样本可以请求子进程，但不能决定启动参数
//   I2 每个受监督子进程都要过 nonce 握手：preload 装完 hook 写一行到 stderr，
//      broker 比对不上就 kill —— 静默失败的 preload 与成功的 preload 看起来一模一样。
//   I3 env 由白名单生成，NODE_OPTIONS 永不出现。实测 NODE_OPTIONS=--allow-fs-read=*
//      确实能把 fs 加宽到 C:/Windows，也能 --import 抢在 preload 之前跑样本的代码。
//   I4 预算在 broker 记账，耗尽即拒，不依赖 OS 报错
//
// 这个文件只做「判定 + 构造」。真正的接线在 apps/runtime-host/src/child.mjs。
//
// 出口清单（这个模块对外只有这些名字，改签名前先看谁在用）：
//   判定类   createDenial / isNodeExecutable / isFlagLike / sanitizeArgs
//   构造类   buildSupervisedArgv / buildSandboxEnv / normalizeBrokerConfig
//   握手类   createNonce / isHandshakeLine / waitForHandshake / HANDSHAKE_PREFIX
//   限额类   activeProcessLimit
//   接线类   installChildBroker（唯一有副作用的出口）
//   常量     DENY_CODE / DENY_REASONS / DEFAULT_BROKER_CONFIG / ENV_ALLOW / ENV_NEVER
//   preload  defaultPreloadUrl / preloadPathFromUrl
// 除 installChildBroker 外全部是纯函数：给同样的输入就给同样的判定，不读盘不发包。
// 想把某个判定挪出去时先回答一个问题：它是否仍然只依赖入参？否则 I1–I4 会跟着散架。

import nodeChildProcess from 'node:child_process';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';

export const DENY_CODE = 'JRL_SPAWN_DENIED';

// 拒绝理由是一份封闭词表：审计里的 reason 只有这几个值，
// 否则下游按 reason 分桶统计时会不断冒出新拼写。
export const DENY_REASONS = [
  'mode_deny',
  'depth_exceeded',
  'budget_exhausted',
  'non_node_not_allowed',
  'shell_not_allowed',
  'detached_not_allowed',
  'flag_injection',
  'sync_not_supported',
  'no_target',
  'handshake_timeout',
];

const NODE_NAMES = new Set(['node', 'node.exe', 'nodejs', 'nodejs.exe']);

export const DEFAULT_BROKER_CONFIG = {
  mode: 'deny',
  maxDepth: 1,
  maxSpawns: 4,
  allowNode: true,
  // 设计文档原写 500ms；实测本机 preload 增量约 40ms，但 CI 的 windows-latest
  // 冷启动明显更慢，500ms 会出现「正常任务被 kill」的假阴性。给到 2s。
  handshakeTimeoutMs: 2000,
};

function toCount(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

// 配置解析失败必须落到「更严」那一侧：写错、写空、写成 allow，一律退回 deny。
export function normalizeBrokerConfig(raw) {
  const r = raw || {};
  const rawMode = String(r.mode == null ? 'deny' : r.mode).trim().toLowerCase();
  const mode = rawMode === 'supervise' ? 'supervise' : 'deny';
  return {
    mode,
    maxDepth: toCount(r.maxDepth, DEFAULT_BROKER_CONFIG.maxDepth),
    maxSpawns: toCount(r.maxSpawns, DEFAULT_BROKER_CONFIG.maxSpawns),
    allowNode: r.allowNode === undefined ? true : r.allowNode !== false,
    handshakeTimeoutMs: toCount(r.handshakeTimeoutMs, DEFAULT_BROKER_CONFIG.handshakeTimeoutMs) || DEFAULT_BROKER_CONFIG.handshakeTimeoutMs,
  };
}

export function createDenial(reason, detail) {
  const d = detail || {};
  const suffix = d.target ? ' (' + String(d.target) + ')' : '';
  const err = new Error('[child-broker] spawn denied: ' + reason + suffix);
  err.code = DENY_CODE;
  err.reason = reason;
  if (d.target) err.target = String(d.target);
  if (d.flags && d.flags.length) err.flags = d.flags.slice();
  return err;
}

export function isNodeExecutable(cmd, nodeBin) {
  if (typeof cmd !== 'string' || !cmd) return false;
  const base = path.basename(cmd).toLowerCase();
  if (NODE_NAMES.has(base)) return true;
  if (!nodeBin) return false;
  if (cmd.indexOf('/') < 0 && cmd.indexOf('\\') < 0) return false;
  try {
    return path.resolve(cmd).toLowerCase() === path.resolve(nodeBin).toLowerCase();
  } catch (_) {
    return false;
  }
}

export function isFlagLike(token) {
  return typeof token === 'string' && token.length > 0 && token.charAt(0) === '-';
}

// spawn / execFile 的参数里，第 0 项是脚本，其余是脚本自己的参数。
function firstScript(args) {
  const a = Array.isArray(args) ? args[0] : undefined;
  return typeof a === 'string' && a.length > 0;
}

// 单个以 - 开头的 token 就足以毁掉整个边界（--allow-fs-read=* 是最贵的一个），
// 所以整次调用拒绝，而不是悄悄过滤掉那个 token —— 悄悄过滤会让调用方以为参数生效了。
export function sanitizeArgs(args) {
  const list = Array.isArray(args) ? args : [];
  const kept = [];
  const rejected = [];
  for (const a of list) {
    if (isFlagLike(a)) { rejected.push(String(a)); continue; }
    kept.push(a);
  }
  return { ok: rejected.length === 0, args: kept, rejected };
}

// 固定前缀（权限模型 + 读路径 + 可选 preload）由这里写死，样本的参数只能接在 target 之后。
export function buildSupervisedArgv(opts) {
  const o = opts || {};
  const target = String(o.target || '');
  if (!target) throw new TypeError('[child-broker] buildSupervisedArgv needs a target');
  const sample = sanitizeArgs(o.args);
  if (!sample.ok) throw createDenial('flag_injection', { target, flags: sample.rejected });

  const argv = [];
  if (o.permissionModel !== false) {
    argv.push('--permission');
    for (const p of (o.readPaths || [])) argv.push('--allow-fs-read=' + path.resolve(String(p)));
    for (const p of (o.writePaths || [])) argv.push('--allow-fs-write=' + path.resolve(String(p)));
    // --allow-child-process 由深度决定，不由 Node 决定：实测 Node 不会把它继承给孙进程，
    // 所以「还能不能再往下开一代」这件事只有我们自己说了算。
    if (o.allowChildProcess === true) argv.push('--allow-child-process');
  }
  if (o.preloadUrl) {
    argv.push('--import', String(o.preloadUrl));
  }
  argv.push(target);
  for (const a of sample.args) argv.push(a);
  return argv;
}

// ---------------------------------------------------------------- env 白名单

// 允许穿透到孙进程的变量：只留「操作系统事实」，一个「解释器行为开关」都不留。
// USERPROFILE / APPDATA / LOCALAPPDATA 与 runtime-host 的 buildChildEnv 对齐 ——
// 少了它们，node 在 Windows 上连用户级缓存都找不到，样本会以看不懂的方式失败。
export const ENV_ALLOW = [
  'SystemRoot', 'SystemDrive', 'windir', 'TEMP', 'TMP', 'PATH', 'COMSPEC', 'ComSpec', 'PATHEXT',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
];

// 显式列出「永不穿透」的一族。白名单已经保证它们进不来；这份清单存在的意义是
// 当有人想把 opts.env 挑拣合并进来时，有据可依地说明为什么整份丢弃比挑拣安全。
// 两条实测：NODE_OPTIONS=--allow-fs-read=* 能读到 C:/Windows/win.ini；
// NODE_OPTIONS=--import=<evil> 会抢在 preload 之前执行。挑拣漏一个就全废。
export const ENV_NEVER = [
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_V8_COVERAGE', 'NODE_DEBUG',
  'NODE_REPL_EXTERNAL_MODULE', 'NODE_CHANNEL_FD', 'NODE_PRESERVE_SYMLINKS',
];

// 从父进程 env 里挑白名单 + 注入策略，不合并样本来源 env。
export function buildSandboxEnv(extra, source) {
  const src = source && typeof source === 'object' ? source : process.env;
  const out = {};
  for (const k of ENV_ALLOW) {
    if (src[k] !== undefined) out[k] = String(src[k]);
  }
  for (const k of ENV_NEVER) delete out[k];
  const e = extra && typeof extra === 'object' ? extra : {};
  for (const k of Object.keys(e)) {
    if (ENV_NEVER.indexOf(k) >= 0) continue;
    const v = e[k];
    if (v === undefined || v === null) continue;
    out[k] = String(v);
  }
  return out;
}

// ---------------------------------------------------------------- nonce 握手

export const HANDSHAKE_PREFIX = '[jrl-handshake] ';

export function createNonce() {
  return crypto.randomBytes(16).toString('hex');
}

// preload 装完 hook 写的一行是 `[jrl-handshake] <nonce>`。只认完全一致 ——
// preload 自己失败时写的是 `[jrl-handshake] FAILED ...`，同样对不上，同样被杀。
export function isHandshakeLine(line, nonce) {
  if (typeof line !== 'string' || !nonce) return false;
  const s = line.trim();
  if (s.indexOf(HANDSHAKE_PREFIX) !== 0) return false;
  return s.slice(HANDSHAKE_PREFIX.length).trim() === String(nonce);
}

// 只读首行、上限 512 字节、读到即摘监听：不持续读管道，broker 不会变成内存放大器。
// 超时或 nonce 不符一律 kill —— 一个「跑着但没有边界」的子进程比一个失败的任务更贵。
export function waitForHandshake(child, nonce, timeoutMs) {
  return new Promise(function (resolve) {
    let settled = false;
    let buffer = '';
    let timer = null;
    function finish(ok, reason) {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      try {
        if (child && child.stderr && child.stderr.removeListener) child.stderr.removeListener('data', onData);
        // 摘了监听还要把流放掉，否则管道缓冲区填满后孙进程会卡在 write 上 ——
        // 一个「握手成功但随后静默挂住」的子进程比握手失败更难查。
        if (child && child.stderr && typeof child.stderr.resume === 'function') child.stderr.resume();
      } catch (_) {}
      if (!ok) {
        try { if (child && typeof child.kill === 'function') child.kill('SIGKILL'); } catch (_) {}
      }
      resolve({ ok: ok, reason: reason || null });
    }
    function onData(chunk) {
      if (settled) return;
      buffer += String(chunk);
      const nl = buffer.indexOf('\n');
      if (nl >= 0) {
        const first = buffer.slice(0, nl);
        const ok = isHandshakeLine(first, nonce);
        finish(ok, ok ? null : 'nonce_mismatch');
        return;
      }
      if (buffer.length > 512) finish(false, 'nonce_mismatch');
    }
    if (!nonce) { resolve({ ok: false, reason: 'no_nonce' }); return; }
    if (!child || !child.stderr || typeof child.stderr.on !== 'function') {
      resolve({ ok: false, reason: 'no_stderr_pipe' });
      return;
    }
    // 定时器不 unref：unref 之后，若子进程句柄已先被回收，这个 Promise 会永远悬着，
    // 调用方 await 到的是「事件循环空了」而不是超时，排查方向会被彻底带偏。
    // 真子进程句柄本身会让事件循环活着，finish 一出就 clearTimeout，不会白等。
    timer = setTimeout(function () { finish(false, 'timeout'); }, timeoutMs);
    child.stderr.on('data', onData);
    child.on('exit', function () { if (!settled) finish(false, 'exited_before_handshake'); });
    child.on('error', function () { if (!settled) finish(false, 'exited_before_handshake'); });
  });
}

// preload 的默认位置：与本文件同目录。父进程可以不传，传了以传的为准。
export function defaultPreloadUrl() {
  try { return new URL('./preload.mjs', import.meta.url).href; } catch (_) { return ''; }
}

export function preloadPathFromUrl(url) {
  try { return fileURLToPath(String(url)); } catch (_) { return ''; }
}
// ActiveProcessLimit 是 Job 内进程总数上限，宿主自己占一个（实测 limit=1 时宿主就满了）。
export function activeProcessLimit(maxSpawns, maxDepth) {
  const s = toCount(maxSpawns, DEFAULT_BROKER_CONFIG.maxSpawns);
  const d = toCount(maxDepth, DEFAULT_BROKER_CONFIG.maxDepth);
  return 1 + s * Math.max(1, d);
}

export function installChildBroker(opts) {
  const o = opts || {};
  const cfg = normalizeBrokerConfig(o.config);
  const nodeBin = String(o.nodeBin || process.execPath);
  const projectRoot = o.projectRoot ? path.resolve(String(o.projectRoot)) : '';
  const emit = typeof o.emit === 'function' ? o.emit : function () {};
  const log = typeof o.log === 'function' ? o.log : function () {};
  const depth = toCount(o.depth, 0);

  // preload 是否接线：只有传了 URL 才有东西可握手。不传时仍然允许运行，
  // 但要 log 一句 —— 「没有 preload 就没有握手」这件事不能悄悄地发生。
  const preloadUrl = o.preloadUrl === undefined ? '' : String(o.preloadUrl || '');
  const handshakeEnabled = !!preloadUrl && o.handshake !== false;
  if (cfg.mode === 'supervise' && !preloadUrl) {
    log('[child-broker] WARNING: supervise without a preload; grandchildren run outside every hook');
  }

  const state = { spawned: 0, denied: 0, byReason: {}, depth, handshakes: 0, handshakeFailures: 0 };
  const restores = [];
  // cp 可注入：单测用假对象断言「真正传给 spawn 的 argv」，不依赖本机真的起进程。
  const cp = o.cp || nodeChildProcess;

  function budgetLeft() { return Math.max(0, cfg.maxSpawns - state.spawned); }

  function decide(cmd, args, options, api) {
    const target = String(cmd == null ? '' : cmd);
    const options2 = options || {};
    if (cfg.mode !== 'supervise') return { ok: false, reason: 'mode_deny', target };
    // exec 必然 shell:true，等于把 cmd.exe 交出去；不给逃生门是刻意的。
    if (api === 'exec') return { ok: false, reason: 'shell_not_allowed', target };
    // 同步 API 完不成握手（返回前拿不到子进程 stderr），保留它等于留一个假受监督入口。
    if (api === 'spawnSync' || api === 'execFileSync') return { ok: false, reason: 'sync_not_supported', target };
    if (options2.shell) return { ok: false, reason: 'shell_not_allowed', target };
    if (options2.detached) return { ok: false, reason: 'detached_not_allowed', target };
    if (!cfg.allowNode) return { ok: false, reason: 'non_node_not_allowed', target };
    if (!isNodeExecutable(target, nodeBin)) return { ok: false, reason: 'non_node_not_allowed', target };
    if (state.depth >= cfg.maxDepth) return { ok: false, reason: 'depth_exceeded', target };
    if (state.spawned >= cfg.maxSpawns) return { ok: false, reason: 'budget_exhausted', target };
    if ((api === 'spawn' || api === 'execFile') && !firstScript(args)) {
      return { ok: false, reason: 'no_target', target };
    }
    const sane = sanitizeArgs(args);
    if (!sane.ok) return { ok: false, reason: 'flag_injection', target, flags: sane.rejected };
    return { ok: true, reason: null, target };
  }

  function audit(decision, api, property, op) {
    const d = {
      action: decision.ok ? 'spawned' : 'denied',
      api,
      mode: cfg.mode,
      target: decision.target || '',
      depth: state.depth,
      budgetLeft: budgetLeft(),
    };
    if (!decision.ok) {
      d.reason = decision.reason;
      if (decision.flags) d.flags = decision.flags.slice();
      state.denied++;
      state.byReason[decision.reason] = (state.byReason[decision.reason] || 0) + 1;
    }
    // 审计是旁路：写不进去最多丢一条记录，绝不改变这次调用的命运。
    // op 也可被覆盖：握手失败不是 spawn，把它记成 spawn 会让「按 op 分桶」的下游统计说谎。
    try { emit('child_process', property, op || 'spawn', decision.ok ? 'observed' : 'blocked', d); } catch (_) {}
    return d;
  }

  function propertyOf(cmd, args) {
    const tail = Array.isArray(args) && args.length ? ' ' + args.join(' ') : '';
    return String(cmd == null ? '' : cmd) + tail;
  }

  function wrap(name, handler) {
    const orig = cp[name];
    if (typeof orig !== 'function') return;
    cp[name] = function (...args) { return handler(orig, args); };
    restores.push(function () { try { cp[name] = orig; } catch (_) {} });
  }

  // 策略变量必须显式再注入一次：env 白名单只认「操作系统事实」，JRL_* 全在名单外。
  // 不重新注入的话，孙进程会拿到默认的 mode=deny —— 看起来更严，实际是「策略悄悄变了」，
  // 比放行更难查（父进程以为在 supervise，子进程按 deny 跑，行为对不上配置）。
  function strategicEnv(nonce) {
    const extra = {
      JRL_SPAWN_NONCE: nonce,
      JRL_SPAWN_DEPTH: String(depth + 1),
      JRL_SPAWN_MODE: cfg.mode,
      JRL_SPAWN_MAX_DEPTH: String(cfg.maxDepth),
      JRL_SPAWN_MAX_SPAWNS: String(cfg.maxSpawns),
      JRL_SPAWN_ALLOW_NODE: cfg.allowNode ? '1' : '0',
      JRL_SPAWN_HANDSHAKE_TIMEOUT_MS: String(cfg.handshakeTimeoutMs),
      JRL_PERMISSION_MODEL: o.permissionModel === false ? '0' : '1',
    };
    const readPaths = (o.readPaths || []).map(String).filter(Boolean);
    const writePaths = (o.writePaths || []).map(String).filter(Boolean);
    if (readPaths.length) extra.JRL_SPAWN_READ_PATHS = readPaths.join(',');
    if (writePaths.length) extra.JRL_SPAWN_WRITE_PATHS = writePaths.join(',');
    // 网络策略原样透传（同样在 JRL_ 前缀下，但不经过 ENV_ALLOW）。
    for (const k of Object.keys(process.env)) {
      if (k.indexOf('JRL_NET_') === 0) extra[k] = process.env[k];
    }
    return buildSandboxEnv(extra);
  }

  function supervisedOpts(options, hasIpc, nonce) {
    const src = options && typeof options === 'object' ? options : {};
    const out = {};
    for (const k of Object.keys(src)) out[k] = src[k];
    // cwd 一律忽略：子进程 cwd 固定为沙箱临时目录，与父进程同一套隔离语义。
    delete out.cwd;
    delete out.shell;
    delete out.detached;
    delete out.execPath;
    delete out.execArgv;
    // 样本给的 env 整份丢弃，不是挑拣合并：实测 NODE_OPTIONS 一条就能 --import 抢在
    // preload 之前跑代码，也能 --allow-fs-read=* 读遍 C:/Windows。挑拣漏一个就全废。
    delete out.env;
    out.env = strategicEnv(nonce);
    if (hasIpc) {
      out.stdio = src.stdio || ['ignore', 'ignore', 'ignore', 'ipc'];
    } else if (handshakeEnabled) {
      // 握手要读 stderr：前两项沿用样本意愿（pipe 降级 ignore），第三项由 broker 接管。
      const want = Array.isArray(src.stdio) ? src.stdio : [];
      out.stdio = [
        want[0] === 'pipe' ? 'ignore' : (want[0] || 'ignore'),
        want[1] || 'ignore',
        'pipe',
      ];
    }
    return out;
  }

  // 握手失败 = 子进程已经在跑但没有任何边界。先杀，再抛，最后记账。
  function beginHandshake(child, nonce) {
    if (!handshakeEnabled) return null;
    const p = waitForHandshake(child, nonce, cfg.handshakeTimeoutMs);
    p.then(function (r) {
      if (r && r.ok) { state.handshakes++; return; }
      state.handshakeFailures++;
      const why = (r && r.reason) || 'timeout';
      audit({ ok: false, reason: 'handshake_timeout', target: nodeBin }, 'handshake', 'handshake ' + why, 'handshake');
    });
    return p;
  }

  wrap('spawn', function (orig, args) {
    const cmd = args[0];
    const second = args[1];
    const childArgs = Array.isArray(second) ? second : [];
    const options = Array.isArray(second) ? (args[2] || {}) : (second || {});
    const decision = decide(cmd, childArgs, options, 'spawn');
    const d = audit(decision, 'spawn', propertyOf(cmd, childArgs));
    if (!decision.ok) throw createDenial(decision.reason, { target: d.target, flags: d.flags });
    const argv = buildSupervisedArgv({
      target: childArgs[0],
      args: childArgs.slice(1),
      readPaths: o.readPaths || [],
      writePaths: o.writePaths || [],
      permissionModel: o.permissionModel,
      preloadUrl: o.preloadUrl,
      allowChildProcess: state.depth + 1 < cfg.maxDepth,
    });
    state.spawned++;
    const nonce = handshakeEnabled ? createNonce() : '';
    const child = orig.call(cp, nodeBin, argv, supervisedOpts(options, false, nonce));
    // 不给真实 pid：样本拿不到 pid，就不必去 taskkill / wmic 指名道姓。
    try { Object.defineProperty(child, 'pid', { value: null, configurable: true }); } catch (_) {}
    beginHandshake(child, nonce);
    return child;
  });

  wrap('execFile', function (orig, args) {
    const file = args[0];
    const second = args[1];
    const childArgs = Array.isArray(second) ? second : [];
    const options = Array.isArray(second) ? (args[2] || {}) : (second || {});
    const decision = decide(file, childArgs, options, 'execFile');
    const d = audit(decision, 'execFile', propertyOf(file, childArgs));
    if (!decision.ok) throw createDenial(decision.reason, { target: d.target, flags: d.flags });
    const argv = buildSupervisedArgv({
      target: childArgs[0],
      args: childArgs.slice(1),
      readPaths: o.readPaths || [],
      writePaths: o.writePaths || [],
      permissionModel: o.permissionModel,
      preloadUrl: o.preloadUrl,
      allowChildProcess: state.depth + 1 < cfg.maxDepth,
    });
    state.spawned++;
    const nonce = handshakeEnabled ? createNonce() : '';
    // 回调只在调用者真的传了函数时转发：execFile(cmd, args) 不带回调是合法的，
    // 无条件把 args[last] 塞进第 4 位会把 options 或参数数组当成回调，
    // node 直接抛 ERR_INVALID_ARG_TYPE —— 一个原本能跑的调用被我们的包装弄坏。
    const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : undefined;
    const child = orig.call(cp, nodeBin, argv, supervisedOpts(options, false, nonce), cb);
    beginHandshake(child, nonce);
    return child;
  });

  wrap('fork', function (orig, args) {
    const modulePath = String(args[0] == null ? '' : args[0]);
    const childArgs = Array.isArray(args[1]) ? args[1] : [];
    const options = Array.isArray(args[1]) ? (args[2] || {}) : (args[1] || {});
    const decision = decide(nodeBin, childArgs, options, 'fork');
    const d = audit(decision, 'fork', modulePath + (childArgs.length ? ' ' + childArgs.join(' ') : ''));
    if (!decision.ok) throw createDenial(decision.reason, { target: d.target, flags: d.flags });
    const execArgv = buildSupervisedArgv({
      target: modulePath,
      args: [],
      readPaths: o.readPaths || [],
      writePaths: o.writePaths || [],
      permissionModel: o.permissionModel,
      preloadUrl: o.preloadUrl,
      allowChildProcess: state.depth + 1 < cfg.maxDepth,
    });
    // 最后一项是模块路径本身，不参与 execArgv。
    execArgv.pop();
    state.spawned++;
    const nonce = handshakeEnabled ? createNonce() : '';
    const options2 = supervisedOpts(options, true, nonce);
    options2.execPath = nodeBin;
    options2.execArgv = execArgv;
    const child = orig.call(cp, modulePath, childArgs, options2);
    // fork 自带 ipc 通道，握手仍然走 stderr：ipc 上第一帧是样本说了算的，
    // stderr 的第一行是我们说了算的。
    beginHandshake(child, nonce);
    return child;
  });

  wrap('exec', function (orig, args) {
    const command = args[0];
    const options = typeof args[1] === 'object' && args[1] ? args[1] : {};
    const decision = decide(command, [], options, 'exec');
    const d = audit(decision, 'exec', String(command == null ? '' : command));
    if (!decision.ok) throw createDenial(decision.reason, { target: d.target });
    return orig.apply(cp, args);
  });

  wrap('spawnSync', function (orig, args) {
    const cmd = args[0];
    const second = args[1];
    const childArgs = Array.isArray(second) ? second : [];
    const options = Array.isArray(second) ? (args[2] || {}) : (second || {});
    const decision = decide(cmd, childArgs, options, 'spawnSync');
    const d = audit(decision, 'spawnSync', propertyOf(cmd, childArgs));
    if (!decision.ok) throw createDenial(decision.reason, { target: d.target, flags: d.flags });
    return orig.apply(cp, args);
  });

  wrap('execFileSync', function (orig, args) {
    const file = args[0];
    const second = args[1];
    const childArgs = Array.isArray(second) ? second : [];
    const options = Array.isArray(second) ? (args[2] || {}) : (second || {});
    const decision = decide(file, childArgs, options, 'execFileSync');
    const d = audit(decision, 'execFileSync', propertyOf(file, childArgs));
    if (!decision.ok) throw createDenial(decision.reason, { target: d.target, flags: d.flags });
    return orig.apply(cp, args);
  });

  // ESM 的命名导入对内置模块是快照，不是活绑定：`import { spawn } from 'node:child_process'`
  // 在 patch 之前解析过，就永远指向原函数（v1.3.0 的 net hook 吃过这个亏，只能靠「先装 hook 再 import 样本」绕过）。
  // child_process 有解：syncBuiltinESMExports() 会把已建立的命名空间重新指向当前导出对象，
  // 实测连「装 hook 之前就 import 过的命名空间」也会被更新。这一步必须做 ——
  // 否则样本只要在文件顶部静态 import 一次，broker 就整个被绕过去了。
  if (cp === nodeChildProcess) {
    try { syncBuiltinESMExports(); } catch (_) {}
  }

  log('[child-broker] installed mode=' + cfg.mode + ' depth=' + depth + ' maxSpawns=' + cfg.maxSpawns);

  return {
    installed: true,
    mode: cfg.mode,
    config: cfg,
    stats: state,
    preloadUrl: preloadUrl,
    handshakeEnabled: handshakeEnabled,
    uninstall: function () {
      while (restores.length) {
        const fn = restores.pop();
        try { fn(); } catch (_) {}
      }
      // 还原之后也要同步一次，否则命名空间还指回包装版：装过再卸的进程会继续被拦。
      if (cp === nodeChildProcess) {
        try { syncBuiltinESMExports(); } catch (_) {}
      }
    },
  };
}