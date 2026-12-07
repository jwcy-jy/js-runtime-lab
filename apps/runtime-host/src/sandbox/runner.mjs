// Sandbox Runner: 把 Node 子进程放进 OS 级沙箱执行。
// 对应审计缺陷 D-02（进程树逃逸）与整改方案 D-01（OS 级隔离）。
//
// 两个 provider，语义相同、实现不同，按平台派发：
//   win32  -> job-object：job-host.ps1 + Job Object（下面这套，含它专属的约束 1/2）
//   linux  -> bwrap     ：bubblewrap 命名空间，见 ./bwrap.mjs 的文件头
// 两边都返回同一个信封，`sandbox` 字段说明这一次究竟由谁执行；
// 一个都没有时 `sandbox: "unavailable"` —— 不静默降级成裸 spawn。
//
// 关键实现约束（实测得出，勿改）:
//  1. spawn 必须用 stdio:'ignore'。本环境下父进程若在沙箱 Job 内，
//     任何 stdio:'pipe' 的 spawn 都会 EPERM（ignore/inherit 则成功）。
//  2. 因此子进程输出不能走管道，改用文件通道:
//     job-host.ps1 把 stdout/stderr 与结果信封写成三个文件，runner 轮询读取。
//  3. 不静默降级: Job Object 不可用时返回 sandbox_unavailable，绝不退回裸 spawn。
//  4. 超时、取消、异常退出三条路径由 job-host.ps1 内部 Job 句柄关闭统一清理整棵树。

import { spawn } from 'node:child_process';
import { readFile, unlink, mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { probeBwrap, runInBwrap } from './bwrap.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JOB_HOST = path.join(__dirname, 'job-host.ps1');
const POWERSHELL = process.env.JRL_POWERSHELL || 'powershell.exe';

let cachedAvailability = null;

/**
 * 这个平台上有没有可用的 provider（不管它此刻装没装）。
 *
 * 与 `available` 是两件事，混起来就会说错话：
 *   macOS        -> supported: false, available: false  「这里没有这条路」
 *   Linux 无 bwrap -> supported: true,  available: false  「这条路在，缺工具」
 * 前者该去看 docs/platforms.md 换机器，后者装个包就行。只报一个布尔值时，
 * 两种情况的输出一模一样，读的人只能猜。
 */
export function platformSupport(platform) {
  return platform === 'win32' || platform === 'linux';
}

function readTextSafe(file) {
  return readFile(file, 'utf8').then((s) => s).catch(() => null);
}

/**
 * 探测当前平台的沙箱 provider 是否可用（结果缓存）。
 *
 * 返回值里 `provider` 说明是谁在提供隔离：`job-object` / `bwrap` / `none`。
 * 调用方判断可用性一律读 `.available`，不要把这个对象当布尔用 —— 对象恒真，
 * 这正是 ubuntu 上 CI 连红两轮的成因（见 docs/TODO.md「CI 红」）。
 */
export async function probeSandbox() {
  if (cachedAvailability) return cachedAvailability;
  const supported = platformSupport(process.platform);
  if (process.platform === 'linux') {
    const b = await probeBwrap();
    cachedAvailability = {
      supported,
      available: b.available === true,
      provider: b.available ? 'bwrap' : 'none',
      version: b.version,
      memoryScope: b.memoryScope,
      reason: b.reason || b.memoryScopeReason,
    };
    return cachedAvailability;
  }
  if (process.platform !== 'win32') {
    cachedAvailability = {
      supported,
      available: false,
      provider: 'none',
      reason: 'platform ' + process.platform + ' not supported (see docs/platforms.md)',
    };
    return cachedAvailability;
  }
  const hostOk = await readTextSafe(JOB_HOST).then((s) => s !== null);
  if (!hostOk) {
    cachedAvailability = { supported, available: false, provider: 'none', reason: 'job-host.ps1 missing at ' + JOB_HOST };
    return cachedAvailability;
  }
  const probe = await runRaw({
    args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', '$PSVersionTable.PSVersion.Major'],
    timeoutMs: 20000,
  });
  if (!probe.spawned) {
    cachedAvailability = { supported, available: false, provider: 'none', reason: 'powershell unreachable: ' + probe.error };
  } else if (probe.exitCode !== 0) {
    cachedAvailability = { supported, available: false, provider: 'none', reason: 'powershell probe exit=' + probe.exitCode };
  } else {
    cachedAvailability = {
      supported,
      available: true,
      provider: 'job-object',
      powershellVersion: (probe.stdout || '').trim(),
      jobHost: JOB_HOST,
    };
  }
  return cachedAvailability;
}

/** 以 stdio:'ignore' 启动一个进程，只返回退出码（无输出）。 */
function runRaw(o) {
  const opts = o || {};
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn(POWERSHELL, opts.args || [], {
        stdio: 'ignore',
        windowsHide: true,
        env: opts.env || process.env,
        cwd: opts.cwd,
      });
    } catch (e) {
      resolve({ spawned: false, error: e.code || e.message, exitCode: null });
      return;
    }
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const guard = setTimeout(() => {
      try { p.kill(); } catch (_) {}
      done({ spawned: true, error: 'timeout', exitCode: null, stdout: '', stderr: '' });
    }, (opts.timeoutMs || 60000) + 15000);
    p.on('error', (e) => { clearTimeout(guard); done({ spawned: false, error: e.code || e.message, exitCode: null }); });
    p.on('close', (code) => { clearTimeout(guard); done({ spawned: true, exitCode: code, stdout: '', stderr: '' }); });
  });
}

function makeWorkDir() {
  const id = 'jrl-sbx-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
  return path.join(os.tmpdir(), id);
}

async function waitForFile(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = await readTextSafe(file);
    if (s !== null && s.length > 0) return s;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

/**
 * 在 Job Object 内执行一个进程。
 * @param {object} opts {node, args, timeoutMs, memoryLimitMb, activeProcessLimit, cancelFile, env, workDir}
 * @returns {Promise<object>} 结构化结果信封
 */
export async function runInSandbox(opts) {
  const o = opts || {};
  const node = o.node;
  const args = o.args || [];
  const timeoutMs = typeof o.timeoutMs === 'number' ? o.timeoutMs : 3000;
  const memoryLimitMb = o.memoryLimitMb || 0;
  const activeProcessLimit = o.activeProcessLimit || 0;
  const cancelFile = o.cancelFile || '';
  const env = o.env || process.env;

  // provider 派发。traceDir 与 netMode 只有 bwrap 用得上：命名空间里唯一可写的
  // 是 trace 目录，网络默认整段切断 —— 这两条在 Job Object 上由别的东西保证，
  // 所以它们不是可选装饰，而是 bwrap 侧不降级的前提。
  const chosen = await probeSandbox();
  if (chosen.provider === 'bwrap') {
    return runInBwrap({
      node,
      args,
      timeoutMs,
      memoryLimitMb,
      activeProcessLimit,
      env,
      traceDir: o.traceDir,
      cwd: o.workDir,
      netMode: o.netMode,
    });
  }

  if (!node) {
    return {
      ok: false, sandbox: 'job-object', jobAssigned: false, pid: null,
      timedOut: false, cancelled: false, exitCode: null,
      stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0,
      pollCount: 0, readError: 'missing node executable path',
    };
  }

  const avail = await probeSandbox();
  if (!avail.available) {
    return {
      ok: false, sandbox: 'unavailable', sandboxUnavailable: true, jobAssigned: false, pid: null,
      timedOut: false, cancelled: false, exitCode: null,
      stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0,
      pollCount: 0, readError: avail.reason,
    };
  }

  const workDir = o.workDir || makeWorkDir();
  await mkdir(workDir, { recursive: true });
  const envFile = path.join(workDir, 'envelope.json');
  const outFile = path.join(workDir, 'stdout.txt');
  const errFile = path.join(workDir, 'stderr.txt');

  const psArgs = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', JOB_HOST,
    '-NodeExe', node,
    '-ArgsJson', JSON.stringify(args),
    '-TimeoutMs', String(timeoutMs),
    '-MemoryLimitMb', String(memoryLimitMb),
    '-ActiveProcessLimit', String(activeProcessLimit),
    '-CancelFile', cancelFile,
    '-StdoutFile', outFile,
    '-StderrFile', errFile,
    '-EnvelopeFile', envFile,
    '-EnvJson', JSON.stringify(env),
  ];

  const host = await runRaw({
    args: psArgs,
    env,
    timeoutMs: timeoutMs + 30000,
    cwd: workDir,
  });

  const envelopeRaw = await waitForFile(envFile, 5000);
  let envelope = null;
  if (envelopeRaw) {
    try { envelope = JSON.parse(envelopeRaw.trim()); } catch (_) { envelope = null; }
  }

  const cleanup = async () => {
    for (const f of [envFile, outFile, errFile]) { try { await unlink(f); } catch (_) {} }
    try { await (await import('node:fs/promises')).rm(workDir, { recursive: true, force: true }); } catch (_) {}
  };

  if (!envelope) {
    const errText = (await readTextSafe(errFile)) || '';
    const outText = (await readTextSafe(outFile)) || '';
    await cleanup();
    return {
      ok: false, sandbox: 'job-object', jobAssigned: false, pid: null,
      timedOut: false, cancelled: false, exitCode: host.exitCode,
      stdout: outText, stderr: errText, stdoutBytes: outText.length, stderrBytes: errText.length,
      pollCount: 0,
      readError: host.error
        ? 'job-host did not run: ' + host.error
        : 'job-host produced no envelope file (ps exit=' + host.exitCode + ')',
    };
  }

  let stdout = envelope.stdout || '';
  let stderr = envelope.stderr || '';
  let readError = envelope.readError || '';
  if (envelope.stdoutFileWritten) {
    const s = await readTextSafe(outFile);
    if (s === null) readError += 'readStdoutFile:missing; ';
    else stdout = s;
  }
  if (envelope.stderrFileWritten) {
    const s = await readTextSafe(errFile);
    if (s === null) readError += 'readStderrFile:missing; ';
    else stderr = s;
  }
  await cleanup();

  return {
    ok: envelope.ok === true,
    sandbox: 'job-object',
    jobAssigned: envelope.jobAssigned === true,
    pid: envelope.pid,
    timedOut: envelope.timedOut === true,
    cancelled: envelope.cancelled === true,
    exitCode: typeof envelope.exitCode === 'number' ? envelope.exitCode : null,
    stdout,
    stderr,
    stdoutBytes: typeof envelope.stdoutBytes === 'number' ? envelope.stdoutBytes : stdout.length,
    stderrBytes: typeof envelope.stderrBytes === 'number' ? envelope.stderrBytes : stderr.length,
    pollCount: envelope.pollCount || 0,
    readError,
  };
}
