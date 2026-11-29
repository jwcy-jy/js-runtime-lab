// P2 网络观测演示：跑一个会发 fetch + XMLHttpRequest 的样本，把观测到的请求打到控制台。
//
// 用法：
//   node scripts/net-observe.mjs                 # observe（默认）：记录 + 合成响应，不发真包
//   node scripts/net-observe.mjs --mode=observe --passthrough   # 记录 + 真发出去
//   node scripts/net-observe.mjs --mode=block --allow=example.com  # 记录 + 按白名单拦截
//   node scripts/net-observe.mjs --mode=off      # 对照组：什么都不装
//
// block 模式下被拒的请求会先发一条 action:'blocked' 审计事件再失败，所以这里能看到拒绝理由。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigFile, runTask } from '../apps/runtime-host/src/index.mjs';
import { analyze } from '../apps/trace-analyzer/src/index.mjs';
import { loadPolicy, reviewAnalysis } from '../packages/policy-engine/src/index.mjs';
import { renderReport } from '../apps/report-engine/src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TAG = '[js-runtime-lab]';

function argOf(name, fallback) {
  const hit = process.argv.find((a) => a === '--' + name || a.startsWith('--' + name + '='));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  if (eq === -1) return true;
  return hit.slice(eq + 1);
}

const mode = String(argOf('mode', 'observe')).toLowerCase();
const passthrough = argOf('passthrough', false) === true || argOf('passthrough', '') === 'true';
const allow = String(argOf('allow', '') || '').split(',').map((s) => s.trim()).filter(Boolean);

if (!['off', 'observe', 'block'].includes(mode)) {
  console.error(TAG + ' unknown --mode=' + mode + ' (expected off | observe | block)');
  process.exit(2);
}
if (mode === 'block' && !allow.length) {
  console.error(TAG + ' --mode=block needs --allow=<host[,host]>. Empty allow list means "deny everything", which is rarely what you want here.');
  process.exit(2);
}

const cfg = await loadConfigFile(path.join(ROOT, 'config/default.json'), { quiet: true });
cfg.net = Object.assign({}, cfg.net || {}, { mode, passthrough, allowHosts: allow });
// 真发包时给一个更宽的预算：真实 DNS + TLS 握手里很容易吃掉 3 秒。
// 真发包时给更宽的预算。实测本机对不存在域名（api.example.com）的 DNS 解析要 ~7.7 秒
// 才返回 ENOTFOUND，两次串行就超过 10 秒，所以这里给 30 秒。
if (passthrough) cfg.runtime.maxRuntimeMs = Math.max(Number(cfg.runtime.maxRuntimeMs) || 3000, 30000);

const sample = path.join(ROOT, 'samples/authorized/net-fetch-probe.mjs');
const taskId = 'net-' + mode + '-' + Date.now();
const traceDir = path.join(ROOT, 'traces', taskId);

console.log(TAG + ' net mode      : ' + mode);
console.log(TAG + ' passthrough   : ' + (passthrough ? 'yes (real traffic)' : 'no (synthetic responses only)'));
if (mode === 'block') console.log(TAG + ' allow list    : ' + allow.join(', '));
console.log(TAG + ' sample        : ' + path.relative(ROOT, sample));

const { status, events, sandbox, exit_code, summary } = await runTask({
  taskId,
  sample,
  envVersion: 'v2',
  cfg,
  traceDir,
});

const netEvents = events.filter((e) => e.type === 'network_request' || e.type === 'network_response');
const requests = netEvents.filter((e) => e.type === 'network_request');
const responses = netEvents.filter((e) => e.type === 'network_response');

console.log('');
console.log(TAG + ' task status   : ' + status + '   sandbox: ' + sandbox + '   exit_code: ' + exit_code);
console.log(TAG + ' events        : ' + events.length + ' total, ' + requests.length + ' network requests');
console.log('');

if (!requests.length) {
  console.log(TAG + ' no network request was recorded.');
  if (mode === 'off') console.log(TAG + ' (expected: mode=off installs no hook at all)');
} else {
  const width = { n: 3, kind: 14, method: 6, host: 24 };
  const pad = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s).padEnd(n));
  console.log('  ' + pad('#', width.n) + ' ' + pad('KIND', width.kind) + ' ' + pad('METHOD', width.method) + ' ' + pad('HOST', width.host) + ' PATH / STATUS');
  console.log('  ' + '-'.repeat(96));
  requests.forEach((req, i) => {
    const d = req.details || {};
    let u;
    try { u = new URL(d.url); } catch (_) { u = { pathname: d.url, search: '' }; }
    const target = u.pathname + (u.search || '');
    const match = responses.find((r) => (r.details || {}).kind === d.kind && (r.details || {}).url === d.url);
    const rd = (match && match.details) || {};
    const tail = rd.blocked
      ? 'BLOCKED (' + (rd.reason || 'denied') + ')'
      : (rd.transport === 'synthetic' ? 'synthetic ' + rd.status_code : (rd.status_code ? String(rd.status_code) : 'pending'));
    console.log('  ' + pad(i + 1, width.n) + ' ' + pad(d.kind, width.kind) + ' ' + pad(d.method, width.method) + ' ' + pad(d.host, width.host) + ' ' + target + '   [' + tail + ']');
    if (d.body_bytes) console.log('  ' + ' '.repeat(width.n) + ' ' + 'body ' + d.body_bytes + 'B  ' + (d.body_preview || '').replace(/\s+/g, ' ').slice(0, 90));
    const hnames = d.header_names || [];
    if (hnames.length) console.log('  ' + ' '.repeat(width.n) + ' ' + 'headers ' + hnames.join(', '));
  });
  console.log('');
  console.log(TAG + ' distinct hosts: ' + ((summary.net && summary.net.hosts) || []).join(', ') || '(none)');
}

if (summary.net) {
  const n = summary.net;
  console.log(TAG + ' net stats     : requests=' + n.requests + ' synthetic=' + n.synthesized +
    ' passthrough=' + n.passedThrough + ' blocked=' + n.blocked + ' errors=' + n.errors +
    (n.truncated ? ' truncated=true' : ''));
  // xhrHooked=false 表示环境本来没有 XMLHttpRequest，观测层没有伪造它 ——
  // 这轮 XHR 出站属于明示盲区，报告里要能看出来，不能当成「没有 XHR 流量」。
  if (n.xhrHooked === false) {
    console.log(TAG + ' xhr           : not hooked (environment has no XMLHttpRequest; nothing was fabricated)');
  }
}

// 样本自己报的结果：能看出合成响应是否让它继续跑完
const resultEvent = events.find((e) => e.type === 'exception');
if (resultEvent) console.log(TAG + ' sample exception: ' + ((resultEvent.details || {}).message || ''));

const { analysis } = await analyze(traceDir);
const policy = await loadPolicy(path.join(ROOT, 'config/policy.json'));
const review = reviewAnalysis(analysis, policy);
const report = await renderReport({
  taskId,
  summary: Object.assign({}, summary, { env_version: 'v2' }),
  analysis,
  outDir: path.join(ROOT, 'reports'),
});

console.log('');
console.log(TAG + ' recommendations: ' + (review.decisions.length ? review.decisions.map((d) => d.target + '.' + d.property + '=' + d.verdict).join(', ') : '(none)'));
console.log(TAG + ' trace         : ' + path.relative(ROOT, traceDir));
console.log(TAG + ' report        : ' + path.relative(ROOT, report));

process.exit(status === 'completed' ? 0 : 1);
