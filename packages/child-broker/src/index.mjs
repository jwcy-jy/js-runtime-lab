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
//   I2 每个受监督子进程必须完成 nonce 握手（握手与 preload 在第三个提交接入）
//   I3 env 由白名单生成，NODE_OPTIONS 永不出现（同上）
//   I4 预算在 broker 记账，耗尽即拒，不依赖 OS 报错
//
// 这个文件只做「判定 + 构造」。真正的接线在 apps/runtime-host/src/child.mjs。

import nodeChildProcess from 'node:child_process';
import path from 'node:path';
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
];

const NODE_NAMES = new Set(['node', 'node.exe', 'nodejs', 'nodejs.exe']);

export const DEFAULT_BROKER_CONFIG = {
  mode: 'deny',
  maxDepth: 1,
  maxSpawns: 4,
  allowNode: true,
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

  const state = { spawned: 0, denied: 0, byReason: {}, depth };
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

  function audit(decision, api, property) {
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
    try { emit('child_process', property, 'spawn', decision.ok ? 'observed' : 'blocked', d); } catch (_) {}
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

  function supervisedOpts(options, hasIpc) {
    const src = options && typeof options === 'object' ? options : {};
    const out = {};
    for (const k of Object.keys(src)) out[k] = src[k];
    // cwd 一律忽略：子进程 cwd 固定为沙箱临时目录，与父进程同一套隔离语义。
    delete out.cwd;
    delete out.shell;
    delete out.detached;
    delete out.execPath;
    delete out.execArgv;
    if (hasIpc) out.stdio = src.stdio || ['ignore', 'ignore', 'ignore', 'ipc'];
    return out;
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
    const child = orig.call(cp, nodeBin, argv, supervisedOpts(options, false));
    // 不给真实 pid：样本拿不到 pid，就不必去 taskkill / wmic 指名道姓。
    try { Object.defineProperty(child, 'pid', { value: null, configurable: true }); } catch (_) {}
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
    return orig.call(cp, nodeBin, argv, supervisedOpts(options, false), args[args.length - 1]);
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
    const options2 = supervisedOpts(options, true);
    options2.execPath = nodeBin;
    options2.execArgv = execArgv;
    return orig.call(cp, modulePath, childArgs, options2);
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