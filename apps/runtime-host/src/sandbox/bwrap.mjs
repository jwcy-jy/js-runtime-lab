// Sandbox Runner (Linux): run a Node child inside bubblewrap namespaces.
// This is the peer of job-host.ps1 + Job Object on Windows, not a degraded path.
//
// Implementation constraints (measured on Kali, do not change):
//  1. stdio goes through pipes. The "stdio must be ignore" rule on Windows comes
//     from spawning a pipe inside a Job Object, which returns EPERM. Linux has no
//     such restriction, so the three-temp-file polling dance is not needed here.
//  2. --ro-bind / / must come BEFORE --bind <traceDir>. Reversed, the writable
//     mount is shadowed by the read-only root and the sample cannot write its trace.
//  3. --unshare-pid plus --die-with-parent is the only source of whole-tree
//     reclamation. Measured: after the parent is killed, 5 background processes
//     inside the namespace went to zero; without them the orphans survive.
//  4. The memory cap cannot be prlimit --as: V8 reserves address space at startup
//     and 150/250/400MB all crash immediately. Only cgroup v2 works
//     (systemd-run --user --scope -p MemoryMax). When that is unavailable the
//     answer is "unsupported", never a silent claim that a cap is in force.
//  5. No silent downgrade: if bwrap cannot build a namespace, return
//     sandbox_unavailable instead of falling back to a bare spawn.

import { spawn } from 'node:child_process';

// The bwrap entry point. Overridable for the same reason JRL_POWERSHELL is on the
// Windows side: the "sandbox disappeared" path has to be testable on a machine
// where the sandbox normally works. Point it at a file that does not exist.
const BWRAP = process.env.JRL_BWRAP || 'bwrap';

let cachedBwrap = null;

function runRaw(command, args, o) {
  const opts = o || {};
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: opts.env || process.env, cwd: opts.cwd });
    } catch (e) {
      resolve({ spawned: false, error: e.code || e.message, exitCode: null, stdout: '', stderr: '' });
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const guard = setTimeout(() => {
      try { p.kill('SIGKILL'); } catch (_) {}
      done({ spawned: true, error: 'timeout', exitCode: null, stdout: out, stderr: err });
    }, opts.timeoutMs || 15000);
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => { clearTimeout(guard); done({ spawned: false, error: e.code || e.message, exitCode: null, stdout: out, stderr: err }); });
    p.on('close', (code) => { clearTimeout(guard); done({ spawned: true, exitCode: code, stdout: out, stderr: err }); });
  });
}

/**
 * The environment systemd-run needs in order to reach the user bus.
 *
 * This is the *launcher's* environment, not the sample's. buildChildEnv hands the
 * sample a curated whitelist, which is the right thing to do -- but systemd-run is
 * our own process, and without the bus address it fails with
 * "Failed to connect to user scope bus via local transport" and exit 1. That exit
 * code used to be read as the sample failing, so every task looked "failed with
 * zero events" while the probe (which ran with the real env) happily passed.
 *
 * Measured on Kali: probe said memoryScope:true, run-one said exit_code 1 and
 * total_events 0, with that message on stderr.
 */
function userBusEnv(base) {
  const env = Object.assign({}, base || process.env);
  if (!env.XDG_RUNTIME_DIR && typeof process.getuid === 'function') {
    env.XDG_RUNTIME_DIR = '/run/user/' + process.getuid();
  }
  if (!env.DBUS_SESSION_BUS_ADDRESS && env.XDG_RUNTIME_DIR) {
    env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=' + env.XDG_RUNTIME_DIR + '/bus';
  }
  return env;
}

// systemd-run and bwrap report their own failures on stderr with these shapes.
// A run that never reached the sample must not be filed as "the sample failed".
const LAUNCHER_ERROR = /Failed to connect to user scope bus|Failed to start transient scope unit|bwrap: |setting up uid map/i;

function launcherFailure(stderr) {
  const text = String(stderr || '');
  const hit = text.match(LAUNCHER_ERROR);
  return hit ? firstLine(text) : '';
}

function firstLine(s) {
  const lines = String(s || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  return lines.length ? lines[0] : '';
}

/**
 * Probe whether bwrap really works (cached).
 *
 * The test is not "which bwrap printed something" but "a minimal sandbox exits 0":
 * a CI container often has bwrap installed with unprivileged user namespaces
 * disabled, and that has to read as unavailable.
 *
 * @returns {Promise<{available: boolean, provider: string, version?: string,
 *   memoryScope: boolean, reason?: string, memoryScopeReason?: string}>}
 */
export async function probeBwrap() {
  if (cachedBwrap) return cachedBwrap;
  if (process.platform !== 'linux') {
    cachedBwrap = {
      available: false,
      provider: 'bwrap',
      memoryScope: false,
      reason: 'platform ' + process.platform + ' not supported by the bwrap provider',
    };
    return cachedBwrap;
  }
  const which = await runRaw(BWRAP, ['--version'], { timeoutMs: 8000 });
  if (!which.spawned || which.exitCode !== 0) {
    cachedBwrap = {
      available: false,
      provider: 'bwrap',
      memoryScope: false,
      reason: 'bwrap not runnable: ' + (which.error || 'exit=' + which.exitCode),
    };
    return cachedBwrap;
  }
  const version = firstLine(which.stdout);
  const minimal = await runRaw(
    BWRAP,
    ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-pid', '--die-with-parent', 'true'],
    { timeoutMs: 12000 },
  );
  if (!minimal.spawned || minimal.exitCode !== 0) {
    const why = minimal.error || firstLine(minimal.stderr) || 'exit=' + minimal.exitCode;
    cachedBwrap = {
      available: false,
      provider: 'bwrap',
      version,
      memoryScope: false,
      reason: 'namespace setup failed: ' + why,
    };
    return cachedBwrap;
  }
  const scope = await runRaw('systemd-run', ['--user', '--scope', '-q', '-p', 'MemoryMax=64M', 'true'], {
    timeoutMs: 12000,
    env: userBusEnv(process.env),
  });
  const memoryScope = scope.spawned && scope.exitCode === 0;
  cachedBwrap = {
    available: true,
    provider: 'bwrap',
    version,
    memoryScope,
    memoryScopeReason: memoryScope
      ? undefined
      : 'systemd-run --user --scope unavailable: ' + (scope.error || firstLine(scope.stderr) || 'exit=' + scope.exitCode),
  };
  return cachedBwrap;
}

/**
 * Build the bwrap argv. Order matters, see constraints 2/3/4 in the file header.
 *
 * @returns {{command: string, args: string[], isolation: object}}
 */
export function bwrapArgv(opts) {
  const o = opts || {};
  const node = o.node;
  const args = o.args || [];
  const traceDir = o.traceDir;
  const netMode = o.netMode || 'off';
  const canScope = o.memoryScope === true;
  const wantMem = typeof o.memoryLimitMb === 'number' && o.memoryLimitMb > 0 && canScope;
  const wantPids = typeof o.activeProcessLimit === 'number' && o.activeProcessLimit > 0 && canScope;

  const inner = [BWRAP];
  inner.push('--ro-bind', '/', '/');
  if (traceDir) inner.push('--bind', traceDir, traceDir);
  inner.push('--tmpfs', '/tmp');
  inner.push('--dev', '/dev');
  inner.push('--proc', '/proc');
  if (netMode === 'off') inner.push('--unshare-net');
  inner.push('--unshare-pid', '--die-with-parent', '--new-session');
  if (o.cwd) inner.push('--chdir', o.cwd);
  inner.push('--');
  inner.push(node);
  for (const a of args) inner.push(a);

  const isolation = {
    write: 'ro-bind',
    pid: 'namespace',
    net: netMode === 'off' ? 'namespace' : 'hooks-only',
    memory: wantMem ? 'systemd-scope' : 'unsupported',
  };

  if (!wantMem && !wantPids) {
    return { command: inner[0], args: inner.slice(1), isolation };
  }

  // The scope wraps bwrap, not the other way round: a kernel-side cap has to be
  // applied to the process that creates the namespace, otherwise the children
  // escape the cgroup the moment bwrap execs.
  const scope = ['systemd-run', '--user', '--scope', '-q', '--collect'];
  if (wantMem) scope.push('-p', 'MemoryMax=' + o.memoryLimitMb + 'M', '-p', 'MemorySwapMax=0');
  if (wantPids) scope.push('-p', 'TasksMax=' + String(o.activeProcessLimit));
  scope.push('--');
  return { command: scope[0], args: scope.slice(1).concat(inner), isolation };
}

/**
 * Run one process inside a bwrap namespace.
 *
 * @param {object} opts {node, args, traceDir, cwd, env, timeoutMs,
 *   memoryLimitMb, activeProcessLimit, netMode}
 * @returns {Promise<object>} the same envelope shape as runInSandbox, plus isolation
 */
export async function runInBwrap(opts) {
  const o = opts || {};
  const noneIsolation = { write: 'none', pid: 'none', net: 'none', memory: 'unsupported' };
  if (!o.node) {
    return {
      ok: false, sandbox: 'bwrap', jobAssigned: false, pid: null,
      timedOut: false, cancelled: false, exitCode: null,
      stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0, pollCount: 0,
      readError: 'missing node executable path', isolation: noneIsolation,
    };
  }
  const avail = await probeBwrap();
  if (!avail.available) {
    return {
      ok: false, sandbox: 'unavailable', sandboxUnavailable: true, jobAssigned: false, pid: null,
      timedOut: false, cancelled: false, exitCode: null,
      stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0, pollCount: 0,
      readError: avail.reason, isolation: noneIsolation,
    };
  }
  const built = bwrapArgv({
    node: o.node,
    args: o.args,
    traceDir: o.traceDir,
    cwd: o.cwd,
    netMode: o.netMode,
    memoryLimitMb: o.memoryLimitMb,
    activeProcessLimit: o.activeProcessLimit,
    memoryScope: avail.memoryScope,
  });
  const timeoutMs = typeof o.timeoutMs === 'number' ? o.timeoutMs : 3000;
  const started = Date.now();
  // The scope has to reach the user bus; the sample inside it gets o.env.
  const launcherEnv = built.command === 'systemd-run' ? userBusEnv(o.env) : (o.env || process.env);
  const r = await runRaw(built.command, built.args, {
    env: launcherEnv,
    timeoutMs: timeoutMs + 5000,
  });
  const timedOut = r.error === 'timeout';
  const exitCode = typeof r.exitCode === 'number' ? r.exitCode : null;
  const launcherError = timedOut ? '' : launcherFailure(r.stderr);
  return {
    ok: !timedOut && exitCode === 0,
    sandbox: 'bwrap',
    // 这里必须写 false。jobAssigned 回答的是「有没有一个 Job Object 挂上了」，
    // Linux 上没有 Job Object；进程树回收由隔离命名空间提供，那是另一件事，
    // 记在 isolation.pid 里。写成 true 就是拿一个平台的机制冒充另一个平台的。
    jobAssigned: false,
    pid: null,
    timedOut,
    cancelled: false,
    exitCode,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    stdoutBytes: (r.stdout || '').length,
    stderrBytes: (r.stderr || '').length,
    pollCount: 1,
    readError: r.spawned === false
      ? 'bwrap did not run: ' + r.error
      : (launcherError ? 'isolation launcher failed: ' + launcherError : ''),
    durationMs: Date.now() - started,
    isolation: built.isolation,
    provider: 'bwrap',
  };
}
