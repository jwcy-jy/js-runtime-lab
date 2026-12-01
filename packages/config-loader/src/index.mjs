// Config loader: resolves runtime paths from environment variables and
// auto-detection, so a fresh clone works on any machine without editing JSON.
//
// Resolution order for the Node runtime binary:
//   1. explicit value passed in (config/default.json runtime.node)
//   2. JS_RUNTIME_NODE environment variable
//   3. process.execPath, when it is already Node >= 22
//   4. "node" found on PATH, when it is Node >= 22
// Never hardcode a local install path here: the repo must stay portable.

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnv, maskSecret, getEnv } from './dotenv.mjs';

export { parseDotEnv, loadDotEnv, getEnv, requireEnv, maskSecret } from './dotenv.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Repository root, derived from this file location (never from a hardcoded drive). */
export const PROJECT_ROOT = path.resolve(__dirname, '../../..');

/** Minimum Node major version required by the runtime host. */
export const MIN_NODE_MAJOR = 22;

export const HINT_PREFIX = '[js-runtime-lab]';

function majorOf(version) {
  const m = /^v?(\d+)/.exec(String(version || ''));
  return m ? Number(m[1]) : 0;
}

function isFile(p) {
  try {
    return !!p && existsSync(p);
  } catch {
    return false;
  }
}

/** True for "C:/x", "\\\\srv\\x" and "/x" — i.e. already absolute. */
function isAbsoluteish(p) {
  return path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p);
}

/**
 * Resolve a configured path. Relative values are tried against the project
 * root first and the current directory second, so a committed example can say
 * "./tools/..." instead of a machine-specific drive letter.
 */
function resolvePortable(value) {
  if (isAbsoluteish(value)) return path.resolve(value);
  const fromRoot = path.resolve(PROJECT_ROOT, value);
  if (isFile(fromRoot)) return fromRoot;
  const fromCwd = path.resolve(process.cwd(), value);
  if (isFile(fromCwd)) return fromCwd;
  return fromRoot;
}

function findExecutableOnPath(names) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

function nodeCandidateNames() {
  return process.platform === 'win32' ? ['node.exe'] : ['node'];
}

/**
 * Resolve the Node binary used to spawn the runtime child process.
 * @returns {{ path: string|null, version: string|null, source: string, ok: boolean }}
 */
export function resolveNodeRuntime(explicit) {
  const candidates = [];

  if (explicit) candidates.push({ value: explicit, source: 'config:runtime.node' });
  if (process.env.JS_RUNTIME_NODE) {
    candidates.push({ value: process.env.JS_RUNTIME_NODE, source: 'env:JS_RUNTIME_NODE' });
  }
  if (process.execPath) candidates.push({ value: process.execPath, source: 'process.execPath' });

  for (const item of candidates) {
    const resolved = resolvePortable(item.value);
    if (!isFile(resolved)) continue;
    const version = process.version; // only trustworthy for execPath; others are verified lazily
    const isExecPath = item.source === 'process.execPath';
    if (isExecPath && majorOf(version) < MIN_NODE_MAJOR) continue;
    return {
      path: resolved,
      version: isExecPath ? version : null,
      source: item.source,
      ok: !isExecPath || majorOf(version) >= MIN_NODE_MAJOR,
    };
  }

  const onPath = findExecutableOnPath(nodeCandidateNames());
  if (onPath) {
    return {
      path: onPath,
      version: null,
      source: 'PATH',
      ok: majorOf(process.version) >= MIN_NODE_MAJOR,
    };
  }

  return { path: null, version: null, source: 'none', ok: false };
}

/**
 * Resolve the optional REA gateway entrypoint. REA is an opt-in adapter:
 * when it is absent the core runtime, trace and report pipeline still works.
 * @returns {{ path: string|null, source: string }}
 */
export function resolveReaGateway(explicit) {
  const candidates = [];

  if (explicit) candidates.push({ value: explicit, source: 'config:rea.gatewayEntry' });
  if (process.env.REA_LITE_PROXY) {
    candidates.push({ value: process.env.REA_LITE_PROXY, source: 'env:REA_LITE_PROXY' });
  }
  candidates.push({
    value: path.join(PROJECT_ROOT, 'tools/dsh-rea-mcp-lite/src/proxy.mjs'),
    source: 'project:tools/dsh-rea-mcp-lite',
  });
  candidates.push({
    value: path.join(process.cwd(), 'tools/dsh-rea-mcp-lite/src/proxy.mjs'),
    source: 'cwd:tools/dsh-rea-mcp-lite',
  });

  for (const item of candidates) {
    const resolved = resolvePortable(item.value);
    if (isFile(resolved)) return { path: resolved, source: item.source };
  }
  return { path: null, source: 'none' };
}

function deepMerge(target, source) {
  for (const [key, value] of Object.entries(source || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      target[key] = deepMerge(target[key] && typeof target[key] === 'object' ? target[key] : {}, value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

function envInt(name, current) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return current;
  const n = Number(raw);
  return Number.isFinite(n) ? n : current;
}

function envBool(name, current) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return current;
  return /^(1|true|yes|on)$/i.test(raw);
}

// 开关型环境变量：on 与 off 两侧都认，都认不出时保留原值。
// envBool 只认「开」，于是 NET_ALLOW_LOOPBACK=off 会被读成 false 又立刻被当成「没写」——
// 想关的人得不到关，比不提供这个变量更糟。
function envSwitch(name, current) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return current;
  const s = String(raw).trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on' || s === 'all') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off' || s === 'none') return false;
  return current;
}

// mode 是封闭枚举，envEnum 只认列出来的写法。认不出就保留原值：
// 把拼错的 supervise 静默升成 supervise 会让人以为改生效了，静默降成 deny 同样会。
const SPAWN_MODES = ['deny', 'supervise'];
function envEnum(name, current, allowed) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return current;
  const s = String(raw).trim().toLowerCase();
  return allowed.indexOf(s) === -1 ? current : s;
}

/** Apply supported environment overrides on top of the JSON config. */
export function applyEnvOverrides(cfg) {
  cfg.runtime = cfg.runtime || {};
  cfg.trace = cfg.trace || {};
  cfg.rea = cfg.rea || {};

  // 这里没有 runtime.port：仓库里从来就没有常驻服务，读它只会让人以为有。
  // 曾经的 JS_RUNTIME_PORT 与 config/default.json 的 port 一起删掉了（docs/TODO.md 的 B2）。
  cfg.runtime.maxConcurrency = envInt('JS_RUNTIME_MAX_CONCURRENCY', cfg.runtime.maxConcurrency);
  cfg.runtime.maxRuntimeMs = envInt('JS_RUNTIME_MAX_RUNTIME_MS', cfg.runtime.maxRuntimeMs);
  cfg.runtime.maxMemoryMb = envInt('JS_RUNTIME_MAX_MEMORY_MB', cfg.runtime.maxMemoryMb);
  cfg.runtime.maxProcesses = envInt('JS_RUNTIME_MAX_PROCESSES', cfg.runtime.maxProcesses);

  cfg.trace.maxEvents = envInt('JS_RUNTIME_MAX_TRACE_EVENTS', cfg.trace.maxEvents);
  cfg.trace.maxEventBytes = envInt('JS_RUNTIME_MAX_EVENT_BYTES', cfg.trace.maxEventBytes);
  cfg.trace.maxLogBytes = envInt('JS_RUNTIME_MAX_LOG_BYTES', cfg.trace.maxLogBytes);

  cfg.rea.enabled = envBool('REA_MCP_ENABLED', cfg.rea.enabled);

  cfg.net = cfg.net || {};
  if (process.env.JS_RUNTIME_NET_MODE) cfg.net.mode = String(process.env.JS_RUNTIME_NET_MODE).toLowerCase();
  cfg.net.passthrough = envBool('JS_RUNTIME_NET_PASSTHROUGH', cfg.net.passthrough);
  if (process.env.JS_RUNTIME_NET_ALLOW_HOSTS !== undefined && process.env.JS_RUNTIME_NET_ALLOW_HOSTS !== '') {
    cfg.net.allowHosts = String(process.env.JS_RUNTIME_NET_ALLOW_HOSTS)
      .split(',').map((s) => s.trim()).filter(Boolean);
  }
  cfg.net.maxRequests = envInt('JS_RUNTIME_NET_MAX_REQUESTS', cfg.net.maxRequests);
  cfg.net.maxBodyBytes = envInt('JS_RUNTIME_NET_MAX_BODY_BYTES', cfg.net.maxBodyBytes);
  cfg.net.allowLoopback = envSwitch('JS_RUNTIME_NET_ALLOW_LOOPBACK', cfg.net.allowLoopback);
  // 原生层开关与 config 里的写法保持一致：all / none / 逗号列表。
  const nativeRaw = process.env.JS_RUNTIME_NET_NATIVE;
  if (nativeRaw !== undefined && nativeRaw !== '') {
    const s = String(nativeRaw).trim().toLowerCase();
    if (s === '0' || s === 'false' || s === 'off' || s === 'none') cfg.net.native = false;
    else if (s === '1' || s === 'true' || s === 'all') cfg.net.native = true;
    else cfg.net.native = s.split(',').map((x) => x.trim()).filter(Boolean);
  }
  cfg.spawn = cfg.spawn || {};
  cfg.spawn.mode = envEnum('JS_RUNTIME_SPAWN_MODE', cfg.spawn.mode, SPAWN_MODES);
  cfg.spawn.maxDepth = envInt('JS_RUNTIME_SPAWN_MAX_DEPTH', cfg.spawn.maxDepth);
  cfg.spawn.maxSpawns = envInt('JS_RUNTIME_SPAWN_MAX_SPAWNS', cfg.spawn.maxSpawns);
  cfg.spawn.allowNode = envBool('JS_RUNTIME_SPAWN_ALLOW_NODE', cfg.spawn.allowNode);
  cfg.spawn.handshakeTimeoutMs = envInt('JS_RUNTIME_SPAWN_HANDSHAKE_TIMEOUT_MS', cfg.spawn.handshakeTimeoutMs);
  return cfg;
}

const printed = new Set();

/** Print a friendly, human-readable summary of the resolved paths (once per process). */
export function printPathHints(cfg, { quiet = false, stream = process.stdout } = {}) {
  if (quiet || printed.has('hint')) return;
  printed.add('hint');
  const rt = (cfg && cfg.runtime) || {};
  const rea = (cfg && cfg.rea) || {};
  const lines = [];
  lines.push(HINT_PREFIX + ' project root  : ' + PROJECT_ROOT);
  lines.push(HINT_PREFIX + ' runtime node  : ' + (rt.node || '(not found)') +
    (rt.node_source ? '  [from ' + rt.node_source + ']' : ''));
  lines.push(HINT_PREFIX + ' REA gateway   : ' + (rea.gatewayEntry || '(not configured, REA adapter disabled)'));
  if (!rt.node) {
    lines.push(HINT_PREFIX + ' WARN: no Node >= ' + MIN_NODE_MAJOR + ' found. Set JS_RUNTIME_NODE to a Node 22+ binary.');
  }
  lines.push(HINT_PREFIX + ' hint: override any of these with env vars, see README "Configuration".');
  for (const line of lines) stream.write(line + '\n');
}

/**
 * Load config/default.json, merge an optional local override file, apply env
 * overrides, then resolve machine-specific paths.
 * @param {string} [file] config file path; defaults to <root>/config/default.json
 * @param {{ quiet?: boolean, localFile?: string }} [opts]
 */
export async function loadConfig(file, opts = {}) {
  // .env is the single place host secrets live; it is loaded before any
  // path resolution so JS_RUNTIME_NODE / REA_LITE_PROXY from the file are honored
  // exactly like exported shell variables.
  const envFile = opts.envFile || getEnv('JS_RUNTIME_ENV_FILE') || path.join(PROJECT_ROOT, '.env');
  const envReport = opts.loadEnv === false ? { file: envFile, found: false, applied: 0, kept: 0, keys: [] } : loadDotEnv(envFile);

  const baseFile = file
    ? path.resolve(process.cwd(), file)
    : path.join(PROJECT_ROOT, 'config/default.json');

  let cfg = {};
  try {
    cfg = JSON.parse(await readFile(baseFile, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      cfg = {};
    } else {
      throw new Error('failed to read config ' + baseFile + ': ' + (err && err.message));
    }
  }

  const localFile = opts.localFile
    || process.env.JS_RUNTIME_CONFIG_LOCAL
    || path.join(path.dirname(baseFile), 'local.json');
  let localLoaded = null;
  if (isFile(localFile)) {
    try {
      deepMerge(cfg, JSON.parse(await readFile(localFile, 'utf8')));
      localLoaded = localFile;
    } catch (err) {
      throw new Error('failed to read local config ' + localFile + ': ' + (err && err.message));
    }
  }

  applyEnvOverrides(cfg);

  const node = resolveNodeRuntime(cfg.runtime && cfg.runtime.node);
  cfg.runtime = Object.assign({}, cfg.runtime, {
    node: node.path,
    node_source: node.source,
    node_version: node.version,
  });

  const rea = resolveReaGateway(cfg.rea && cfg.rea.gatewayEntry);
  cfg.rea = Object.assign({}, cfg.rea, {
    gatewayEntry: rea.path,
    gateway_source: rea.source,
  });

  cfg._meta = { baseFile, localFile: localLoaded, projectRoot: PROJECT_ROOT, envFile: envReport.file, envLoaded: envReport.found, envKeys: envReport.keys };

  // Secrets never enter the JSON config; they are read from .env on demand and
  // only ever surfaced masked, so a config dump cannot leak them.
  cfg.secrets = {
    reaLiteProxy: maskSecret(getEnv('REA_LITE_PROXY')),
    gatewayToken: maskSecret(getEnv('REA_GATEWAY_TOKEN')),
    dshToken: maskSecret(getEnv('DSH_TOKEN')),
  };
  printPathHints(cfg, { quiet: opts.quiet });
  return cfg;
}
