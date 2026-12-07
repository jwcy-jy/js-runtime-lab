// Runtime Host 主服务: 接收任务，在 OS 级沙箱（Windows Job Object / Linux bwrap）内执行样本，
// 收集 trace 与结果，做超时/内存/并发/权限约束，归一化输出。
//
// 对应整改:
//  D-02 进程树生命周期 -> 一律经 sandbox/runner.mjs 的 Job Object 执行，不再裸 spawn
//  D-01a 环境变量泄露 -> 子进程只继承白名单环境变量，不再 {...process.env}
//  D-01 安全边界 -> 默认启用 Node Permission Model，只开放必要读写路径
//  D-11 追加写污染 -> trace 三件套改为整文件覆写
//  D-14 并发失控 -> 进程内并发闸门 maxConcurrency

import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInSandbox, probeSandbox } from './sandbox/runner.mjs';
// trace 三件套的暂存目录 + 原子发布 + SIGINT 清理（见 trace-dir.mjs 头注释）
import { discardStaging, installStagingGuard, publishStaging, stagingDirFor } from './trace-dir.mjs';
import { loadConfig as loadResolvedConfig } from '../../../packages/config-loader/src/index.mjs';
// 取别名：本文件里 activeProcessLimit 已经是一个局部变量（Job Object 的进程上限），
// 同名导入会被 TDZ 静默遮蔽，调用时报 not a function 而不是导入失败 —— 那种报错看不出根因。
import { activeProcessLimit as brokerProcessLimit } from '../../../packages/child-broker/src/index.mjs';
// summary/result 是报告的唯一凭据，落盘前按契约自检（B6）。以前这两个 schema 是空壳。
import { TraceSummarySchema, TaskResultSchema } from '../../../packages/trace-schema/src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(__dirname, 'child.mjs');
const PROJECT_ROOT = path.resolve(__dirname, '../../..');
const PROXY_OBSERVER = path.resolve(PROJECT_ROOT, 'packages/proxy-observer/src/index.mjs');
// 子进程要 import 的 harness 代码面：引导脚本自身、各 packages 模块（observer 依赖
// env-core，broker 依赖 net-observer，preload 又在 broker 目录里）。这是运行必需的，
// 不给就是子进程起不来 —— 但项目根其余部分（config/、.env*、tests/、scripts/）不给。
const HARNESS_READ_PATHS = [
  path.resolve(__dirname),
  path.resolve(PROJECT_ROOT, 'packages'),
];

// 子进程环境变量白名单: 只放行运行必需项，其余一概不传（修 D-01a）
const ENV_ALLOW = [
  'SystemRoot', 'SystemDrive', 'windir', 'TEMP', 'TMP', 'PATH',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT',
];

/**
 * 按 caller 汇总事件来源，例如 { 'read-navigator.mjs@Module.run': 4, 'undici@lib/web/fetch/index.js': 1 }。
 *
 * 用途是回答「这份 trace 里有多少结论其实是库替样本做出的」——那是分布问题，
 * 所以汇总而不是逐条列。旧版本子进程写的 trace 没有 caller，归到 '<none>'，不猜。
 * @param {Array<{caller?: string}>} events
 * @returns {Object<string, number>}
 */
export function callerBreakdown(events) {
  const out = {};
  for (const e of (events || [])) {
    if (!e) continue;
    const key = typeof e.caller === 'string' && e.caller ? e.caller : '<none>';
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

/**
 * 从事件流推出缺失清单。
 *
 * 是纯函数是为了能被单测钉住：同一份 events 两次调用必须逐字节相等。
 * 这份清单的用法是"照着补环境"，顺序一变（比如有人改成先 sort 或改用对象键序），
 * 两次运行 diff 全是噪声，人就再也不看了（docs/TODO.md D2）。
 * @param {Array<{target: string, property: string, status: string}>} events
 * @returns {string[]} 按首次读取顺序去重的 "target.property"
 */
export function missingApisFromEvents(events) {
  return Array.from(new Set((events || []).filter((e) => e && e.status === 'missing').map((e) => e.target + '.' + e.property)));
}

export function buildChildEnv(extra) {
  const out = {};
  for (const k of ENV_ALLOW) {
    if (process.env[k] !== undefined) out[k] = process.env[k];
  }
  return Object.assign(out, extra || {});
}

/**
 * 把 net.native 的三种书写形式归一成子进程认识的字符串。
 * true → 'all'，false → 'none'，字符串数组 → 'net,http,dns'。
 * 子进程侧 parseNativeSwitch 只解析字符串，类型判断必须在这里做完。
 * @param {boolean|string[]|string|undefined} value
 * @returns {string}
 */
/**
 * 把 config.net 翻译成子进程认识的那组 JRL_NET_* 环境变量。
 * 抽成独立函数是为了能单测：这段映射一旦错位，配置改了而子进程没收到，
 * /policies 接口会照实汇报一个它根本没执行的策略 —— 比不生效更难查。
 * @param {object} [netCfg]
 * @returns {Record<string,string>}
 */
export function buildNetEnv(netCfg) {
  const n = netCfg || {};
  return {
    JRL_NET_MODE: String(n.mode || 'off'),
    JRL_NET_PASSTHROUGH: n.passthrough === true ? '1' : '0',
    JRL_NET_ALLOW_HOSTS: (n.allowHosts || []).join(','),
    JRL_NET_MAX_REQUESTS: String(n.maxRequests || 200),
    JRL_NET_MAX_BODY_BYTES: String(n.maxBodyBytes || 2048),
    JRL_NET_SENSITIVE: (n.sensitiveKeys || []).join(','),
    // 回环默认放行，与 policy.mjs 的默认一致：只有明确写了「关」才关。
    JRL_NET_ALLOW_LOOPBACK: isSwitchOff(n.allowLoopback) ? '0' : '1',
    // 原生层开关：true → 'all'，false → 'none'，数组 → 逗号列表。
    // 子进程那侧只认字符串，所以在这里就把三种类型归一成它认识的形式。
    JRL_NET_NATIVE: nativeSwitchToEnv(n.native),
  };
}

/**
 * 判断一个开关配置是不是「关」。
 * JSON 里正确的写法是 false，但手改配置的人常写成 "false" / "0" / "off"。
 * 这个函数与 child.mjs 的 parseNativeSwitch 保持同一套词表，
 * 否则同一份配置在两处会得到相反的解释。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSwitchOff(value) {
  if (value === false || value === 0) return true;
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return s === '0' || s === 'false' || s === 'off' || s === 'none';
}

export function nativeSwitchToEnv(value) {
  if (value === false) return 'none';
  if (value === undefined || value === null || value === true) return 'all';
  if (Array.isArray(value)) return value.map((s) => String(s).trim()).filter(Boolean).join(',') || 'none';
  return String(value);
}

// spawn.mode 是封闭枚举。写错的一律当 deny —— 这是安全侧的唯一正确兜底方向：
// 配置拼错时宁可多拦，也不能因为一个笔误把沙箱敞开。
export const SPAWN_MODES = ['deny', 'supervise'];
export function normalizeSpawnMode(value) {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SPAWN_MODES.indexOf(s) === -1 ? 'deny' : s;
}

/**
 * 把 config.spawn 翻译成子进程认识的那组 JRL_SPAWN_* 环境变量。
 * 与 buildNetEnv 同构、同样抽成纯函数：映射错位时子进程会照着一个
 * 父进程从未校验过的策略运行，而这种不一致在 trace 里看起来完全正常。
 * JRL_SPAWN_DEPTH 由父进程写死为 0，往下每一代由 broker 自己加一。
 * @param {object} [spawnCfg]
 * @returns {Record<string,string>}
 */
export function buildSpawnEnv(spawnCfg) {
  const s = spawnCfg || {};
  return {
    JRL_SPAWN_MODE: normalizeSpawnMode(s.mode),
    JRL_SPAWN_MAX_DEPTH: String(s.maxDepth == null ? 1 : s.maxDepth),
    JRL_SPAWN_MAX_SPAWNS: String(s.maxSpawns == null ? 4 : s.maxSpawns),
    JRL_SPAWN_ALLOW_NODE: s.allowNode === false ? '0' : '1',
    JRL_SPAWN_HANDSHAKE_TIMEOUT_MS: String(s.handshakeTimeoutMs == null ? 2000 : s.handshakeTimeoutMs),
    JRL_SPAWN_DEPTH: '0',
  };
}

// 并发闸门（修 D-14）
let running = 0;
const waiters = [];
async function acquireSlot(limit) {
  if (running < limit) { running++; return () => { running--; const w = waiters.shift(); if (w) w(); }; }
  await new Promise((resolve) => waiters.push(resolve));
  running++;
  return () => { running--; const w = waiters.shift(); if (w) w(); };
}

/**
 * 读取配置并把机器相关路径解析成实际值（Node 运行时、REA 网关）。
 * 真正的解析逻辑在 packages/config-loader：仓库里不保留任何本机盘符路径。
 * @param {string} [file] 配置文件路径
 * @param {{ quiet?: boolean, localFile?: string }} [opts]
 */
export async function loadConfigFile(file, opts = {}) {
  return loadResolvedConfig(file, { quiet: true, ...opts });
}

/**
 * 组装 Node 子进程参数: Permission Model 白名单路径（修 D-01）。
 *
 * 可读面从「整个项目根」收窄到三处，因为项目根里就放着这个沙箱自己的策略文件
 * （config/policy.json、config/default.json）：样本能读策略，等于能照着策略挑没被
 * deny 的动作做。收窄后样本读得到：自己的目录、harness 模块面（运行必需）、trace 目录；
 * 读不到 config/、.env*、tests/、scripts/、reports/。
 *
 * 注意：不要改回 PROJECT_ROOT。改这一行会让 19 个样本的可读面一起变，必须跑完整套
 * 样本回归，不能只看单测。
 */
export function buildChildArgs({ sample, traceDir, cfg }) {
  const rt = (cfg && cfg.runtime) || {};
  const permission = rt.permissionModel !== false;
  const args = [];
  if (permission) {
    args.push('--permission');
    const readPaths = [path.dirname(sample), ...HARNESS_READ_PATHS, traceDir];
    for (const p of readPaths) args.push('--allow-fs-read=' + path.resolve(p));
    args.push('--allow-fs-write=' + path.resolve(traceDir));
    if (rt.allowChildProcess) args.push('--allow-child-process');
  }
  args.push(CHILD);
  return args;
}

/**
 * 运行单个任务。
 * @returns {Promise<{taskId, status, summary, events, sandbox, exit_code, stderr}>}
 */
export async function runTask({ taskId, sample, envVersion, cfg, traceDir, logger, cancelFile }) {
  const log = logger || { info: () => {}, warn: console.error, error: console.error };
  const rt = (cfg && cfg.runtime) || {};
  const tr = (cfg && cfg.trace) || {};
  const netCfg = (cfg && cfg.net) || {};
  const spawnCfg = (cfg && cfg.spawn) || {};
  const node = rt.node || process.execPath;
  if (!node) {
    throw new Error('[js-runtime-lab] no Node runtime resolved. Set JS_RUNTIME_NODE or runtime.node in config/local.json.');
  }
  const maxRuntimeMs = rt.maxRuntimeMs || 3000;
  const maxEvents = tr.maxEvents || 10000;
  const maxEventBytes = tr.maxEventBytes || 4096;
  const maxConcurrency = rt.maxConcurrency || 2;
  const memoryLimitMb = rt.maxMemoryMb || 0;
  const activeProcessLimit = rt.maxProcesses || 0;

  // 三件套先写进 <traceDir>.partial，全部写完才 rename 成最终名字 ——
  // 「目录存在」从此等价于「三件套齐全」。以前是 mkdir 之后逐个写，中途抛错就留下
  // 一个空目录，下游按目录名遍历时会把"没写成"读成"样本什么都没干"（见 trace-dir.mjs）。
  const staging = stagingDirFor(traceDir);
  const eventsPath = path.join(staging, 'events.jsonl');
  const summaryPath = path.join(staging, 'summary.json');
  const resultPath = path.join(staging, 'result.json');
  await mkdir(staging, { recursive: true });
  // Ctrl-C 时清掉自己的暂存目录。正常结束（成功或失败）都要卸载，否则在长驻进程里
  // 每跑一个任务就漏一对监听器。
  const dropStagingGuard = installStagingGuard(staging);

  const release = await acquireSlot(maxConcurrency);
  try {
    const started = Date.now();
    const childEnv = buildChildEnv({
      JRL_SAMPLE: path.resolve(sample),
      JRL_ENV_VERSION: envVersion || 'v2',
      JRL_PROXY_OBSERVER: PROXY_OBSERVER,
      JRL_MAX_EVENTS: String(maxEvents),
      JRL_MAX_EVENT_BYTES: String(maxEventBytes),
      // 子进程看到的是暂存目录：bwrap 的 --bind 要求源目录已经存在，而最终名字
      // 在 rename 之前根本不存在。三件套写完后整个目录改名，样本看到的路径也就跟着变了。
      JRL_TRACE_DIR: path.resolve(staging),
      // P2/P4 网络观测：整段配置翻译成子进程可读的环境变量
      ...buildNetEnv(netCfg),
      // v2.0.0 子进程策略：同样只传策略，读写路径单独给
      ...buildSpawnEnv(spawnCfg),
      JRL_PERMISSION_MODEL: rt.permissionModel === false ? '0' : '1',
      // 孙进程的可读面跟子进程一致：样本目录 + trace 目录 + observer 单文件。
      // 与 buildChildArgs 用同一份清单，两处漂移会让「子进程读不到、孙进程读得到」。
      JRL_SPAWN_READ_PATHS: [path.dirname(sample), ...HARNESS_READ_PATHS, path.resolve(staging)].join(','),
      JRL_SPAWN_WRITE_PATHS: path.resolve(staging),
    });

    // 两道限额互不知情：broker 按 1 + maxSpawns x maxDepth 记账，Job Object 按
    // runtime.maxProcesses 硬截。Job 的额度更小时，样本撞到的是 SPAWN_THROW UNKNOWN
    // 这种无可读性的错误 —— 所以这里只告警，不擅自改用户设的数字。
    if (normalizeSpawnMode(spawnCfg.mode) === 'supervise') {
      const needed = brokerProcessLimit(spawnCfg.maxSpawns, spawnCfg.maxDepth);
      if (rt.maxProcesses && rt.maxProcesses < needed) {
        log.warn(
          { taskId, maxProcesses: rt.maxProcesses, needed },
          'runtime.maxProcesses is below what the child broker budgets; samples hit the Job Object cap before budget_exhausted',
        );
      }
    }

    const sandboxResult = await runInSandbox({
      node,
      args: buildChildArgs({ sample, traceDir: staging, cfg }),
      timeoutMs: maxRuntimeMs,
      cancelFile,
      memoryLimitMb,
      activeProcessLimit,
      env: childEnv,
      // 只有 bwrap provider 会读这两个：命名空间里唯一可写的是 trace 目录，
      // 网络整段切断。Job Object 侧忽略它们（Windows 由 net 钩子与权限模型承担）。
      // 必须是 staging：bwrap 用 --bind <src> <src>，src 不存在就直接失败，
      // 而最终名字要到 publishStaging 才出现。
      traceDir: path.resolve(staging),
      netMode: netCfg.mode || 'off',
    });

    const events = [];
    let truncated = false;
    let oversizeEvents = 0;
    let final = null;
    for (const line of String(sandboxResult.stdout || '').split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      let obj;
      try { obj = JSON.parse(s); } catch (_) { continue; }
      if (obj.__result__) { final = obj; continue; }
      // 子进程侧已经钳过一轮，这条是它换出来的丢弃记录。计数后跳过：
      // 既不进 events（超限事件本来就不该出现），也不静默——summary 里要能看到几条。
      if (obj.__oversize__) { truncated = true; oversizeEvents++; continue; }
      if (events.length >= maxEvents) { truncated = true; continue; }
      // 兜底：老版本子进程没有前置钳制，超限事件还是会到这儿。
      if (JSON.stringify(obj).length > maxEventBytes) { truncated = true; oversizeEvents++; continue; }
      events.push(obj);
    }

    // SIGKILL 是 128 + 9。它有两种成因：cgroup OOM 杀掉了进程，或者有人从外面
    // kill 了它。只有在"确实设了内存上限"的前提下才把它记成 resource_limit ——
    // 没设上限的时候 137 更可能是外部信号，那仍然是 failed。
    const killedByCap = sandboxResult.exitCode === 137 && memoryLimitMb > 0;

    let status;
    if (sandboxResult.sandboxUnavailable) status = 'failed';
    else if (sandboxResult.timedOut) status = 'timeout';
    else if (sandboxResult.cancelled) status = 'cancelled';
    else if (killedByCap) status = 'resource_limit';
    else if (final && final.status === 'failed') status = 'failed';
    else if (sandboxResult.exitCode !== 0 && !final) status = 'failed';
    else status = (final && final.status) || 'completed';

    const summary = {
      task_id: taskId,
      // 这份 trace 是哪个样本跑出来的。任务 id 里带样本名只是 run-one 的命名习惯，
      // run-demo 的目录叫 demo-<ms>，光看目录名谁都认不出跑了什么 —— 于是
      // 「用已有 trace 复现声明」只能靠猜，猜错就把别人的结果当成自己的证据。
      sample: path.basename(sample),
      env_version: envVersion || 'v2',
      started_at: started,
      finished_at: Date.now(),
      duration_ms: Date.now() - started,
      exit_code: sandboxResult.exitCode,
      status,
      sandbox: sandboxResult.sandbox,
      job_assigned: sandboxResult.jobAssigned,
      // 这些承诺是本机内核/命名空间给的，还是只是钩子声明过的，必须分开写。
      // 缺省 null 表示"没记"（老 trace 与 Windows 路径），不是"什么都没隔离"。
      isolation: sandboxResult.isolation || null,
      pid: sandboxResult.pid,
      timed_out: sandboxResult.timedOut,
      cancelled: sandboxResult.cancelled,
      total_events: events.length,
      truncated: truncated || (final && final.truncated === true) || false,
      oversize_events: oversizeEvents,
      missing_apis: missingApisFromEvents(events),
      exceptions: events.filter((e) => e.type === 'exception').map((e) => e.details && e.details.message).filter(Boolean),
      sandbox_read_error: sandboxResult.readError || '',
      net: (final && final.net) || null,
      net_requests: (final && final.net && final.net.requests) || 0,
      // 子进程策略的可读证据：denied > 0 说明 broker 真的拦了，而不是只装了个空壳。
      spawn: (final && final.spawn) || null,
      spawn_spawned: (final && final.spawn && final.spawn.spawned) || 0,
      spawn_denied: (final && final.spawn && final.spawn.denied) || 0,
      callers: callerBreakdown(events),
    };

    // 落盘前先体检。这两个文件是报告的唯一凭据：写出一份自己都不合规的
    // summary，下游各自兜空，最后读起来像"样本没问题"。schema 出错是代码 bug，
    // 不是样本 bug，所以这里直接抛，让这次任务失败得看得见。
    TraceSummarySchema.parse(summary);
    const resultDoc = {
      task_id: taskId,
      sample: path.basename(sample),
      status,
      sandbox: sandboxResult.sandbox,
      job_assigned: sandboxResult.jobAssigned,
      isolation: sandboxResult.isolation || null,
      exit_code: sandboxResult.exitCode,
      timed_out: sandboxResult.timedOut,
      cancelled: sandboxResult.cancelled,
      stdout: final ? JSON.stringify(final) : '',
      stderr: sandboxResult.stderr || '',
      truncated: summary.truncated,
      summary_path: summaryPath,
      events_path: eventsPath,
      error: sandboxResult.sandboxUnavailable ? sandboxResult.readError : (final && final.error) || null,
      net: (final && final.net) || null,
      spawn: (final && final.spawn) || null,
    };
    TaskResultSchema.parse(resultDoc);

    // 整文件覆写，避免多次运行累积污染（修 D-11）
    await writeFile(eventsPath, events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''), 'utf8');
    await writeFile(summaryPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
    await writeFile(resultPath, JSON.stringify(resultDoc, null, 2) + '\n', 'utf8');
    // 三件套齐了才发布。这一步之前抛的任何异常都不会在 traces/ 留下可被当成 trace 的目录。
    await publishStaging(staging, traceDir);

    log.info({ taskId, status, events: events.length, ms: summary.duration_ms, sandbox: sandboxResult.sandbox }, 'task done');
    return {
      taskId, status, summary, events,
      sandbox: sandboxResult.sandbox,
      exit_code: sandboxResult.exitCode,
      stderr: sandboxResult.stderr || '',
    };
  } finally {
    dropStagingGuard();
    // 走到这里暂存目录还在，说明中途抛了错：收掉它，别留半成品。
    // publishStaging 成功时它已经不在了，discardStaging 对不存在是静默的。
    await discardStaging(staging);
    release();
  }
}

export { probeSandbox };
