#!/usr/bin/env node
// js-runtime-lab MCP stdio 网关：只暴露 4 个元工具，
// 把「运行时补环境」与「REA 逆向」两条链路收敛到一个可控工具面。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { readToolModel, reaStatus } from './health.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../..');
const STATE_FILE = path.join(ROOT, 'config/mcp-state.json');
const CONFIG_FILE = path.join(ROOT, 'config/default.json');
const POLICY_FILE = path.join(ROOT, 'config/policy.json');

// 路径解析交给 packages/config-loader：仓库里不保存本机盘符，
// 首次调用时解析一次并缓存（环境变量 / config/local.json 都可覆盖）。
const { loadConfig } = await import(pathToFileURL(path.join(ROOT, 'packages/config-loader/src/index.mjs')).href);
let resolvedPromise = null;
function resolved() {
  if (!resolvedPromise) resolvedPromise = loadConfig(CONFIG_FILE, { quiet: true });
  return resolvedPromise;
}
async function nodeBin() {
  const cfg = await resolved();
  return (cfg.runtime && cfg.runtime.node) || process.execPath || null;
}
async function reaEntry() {
  const cfg = await resolved();
  return (cfg.rea && cfg.rea.gatewayEntry) || null;
}

const GROUPS = {
  runtime: 'Node22 运行时（子进程隔离执行 JS 样本）',
  env: '环境白名单 V1/V2/V3（env-core）',
  proxy: 'Proxy Observer（属性读写/函数调用 trace）',
  trace: 'Trace 三件套（events/summary/result）',
  analysis: '补环境分析 + policy 审核',
  report: 'Markdown 报告输出',
  rea: 'REA 逆向分析（Ghidra/二进制）',
  pcap: 'PCAP 抓包分析（未实现）',
};

function defaultState() {
  return { enabled: ['runtime','env','proxy','trace','analysis','report'], rea: false, pcap: false };
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { return defaultState(); }
}

function saveState(s) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), 'utf8');
  return s;
}

function exists(p) { try { return fs.existsSync(p); } catch { return false; } }

// ---- 单次 MCP 会话工具：向 REA 网关做 initialize + 一次 tools/call ----
function reaSession(node, entry) {
  const child = spawn(node, [entry], { stdio: ['pipe','pipe','pipe'], windowsHide: true });
  let buf = ''; let seq = 0;
  const pending = new Map();
  child.stdout.on('data', (c) => {
    buf += c.toString(); let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i+1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id != null && pending.has(m.id)) { const r = pending.get(m.id); pending.delete(m.id); r(m); }
    }
  });
  function rpc(method, params) {
    const id = ++seq;
    child.stdin.write(JSON.stringify({ jsonrpc:'2.0', id, method, params }) + '\n');
    return new Promise((res) => pending.set(id, res));
  }
  return { child, rpc };
}

async function reaCall(toolName, args) {
  const node = await nodeBin();
  const entry = await reaEntry();
  if (!node || !entry) return { ok:false, error:'REA gateway not configured' };
  return new Promise((resolve) => {
    const timer = setTimeout(() => { try { s.child.kill(); } catch{} resolve({ ok:false, error:'rea timeout' }); }, 120000);
    const s = reaSession(node, entry);
    (async () => {
      try {
        await s.rpc('initialize', { protocolVersion:'2025-11-05', capabilities:{}, clientInfo:{ name:'jrl-mcp', version:'0.1.0' } });
        await s.rpc('notifications/initialized', {});
        const r = await s.rpc('tools/call', { name: toolName, arguments: args || {} });
        clearTimeout(timer); s.child.kill();
        if (r.error) resolve({ ok:false, error: r.error });
        else resolve({ ok:true, result: r.result });
      } catch (e) { clearTimeout(timer); try { s.child.kill(); } catch{} resolve({ ok:false, error: String(e && e.message) }); }
    })();
  });
}

// ---- 工具实现 ----
const TOOLS = [
  { name:'health_check', description:'平台与 REA 网关健康状态（工具数读生成物；probe:true 才真探活）', inputSchema:{ type:'object', properties:{ probe:{ type:'boolean' } }, additionalProperties:false } },
  { name:'list_capabilities', description:'列出当前能力组及启用状态', inputSchema:{ type:'object', properties:{}, additionalProperties:false } },
  { name:'activate_tool_group', description:'启用/停用一个能力组（runtime/analysis/rea/pcap 等）', inputSchema:{ type:'object', properties:{ group:{ type:'string' }, enabled:{ type:'boolean' } }, required:['group','enabled'], additionalProperties:false } },
  { name:'invoke_tool', description:'执行一个操作：run_sample 跑 JS 补环境，或转发 REA 工具（如 list_strings）', inputSchema:{ type:'object', properties:{ tool:{ type:'string' }, arguments:{ type:'object' } }, required:['tool'], additionalProperties:false } },
];

async function healthCheck(args) {
  const st = loadState();
  const node = await nodeBin();
  const entry = await reaEntry();
  // 探活默认关掉：一次 list_strings 实测 3.1–3.4 s，而健康检查是高频调用。
  // 工具数从 data/tools-model.json（生成物）读，读不到就是 null —— 不编数字。
  const wantProbe = !!(args && args.probe);
  let probe = null;
  if (wantProbe && entry && node && exists(entry)) {
    try {
      const r = await reaCall('list_strings', { pattern: 'x' });
      probe = r.ok ? { ok: true, result: r.result } : { ok: false, error: r.error };
    } catch (err) { probe = { ok: false, error: String(err && err.message) }; }
  }
  return {
    ok: true,
    engine: 'js-runtime-lab',
    runtime_node: node && exists(node) ? node : '(missing)',
    config_loaded: exists(CONFIG_FILE),
    groups: st,
    rea: reaStatus({
      entry,
      node,
      entryExists: entry ? exists(entry) : false,
      model: readToolModel(ROOT),
      probe,
    }),
  };
}

async function invokeTool(toolName, args) {
  if (toolName === 'run_sample') {
    const { runTask, loadConfigFile } = await import(pathToFileURL(path.join(ROOT,'apps/runtime-host/src/index.mjs')).href);
    const { analyze } = await import(pathToFileURL(path.join(ROOT,'apps/trace-analyzer/src/index.mjs')).href);
    const { loadPolicy, reviewOutcome } = await import(pathToFileURL(path.join(ROOT,'packages/policy-engine/src/index.mjs')).href);
    const cfg = await loadConfigFile(CONFIG_FILE);
    const sample = args && args.sample;
    const envVersion = (args && args.env_version) || 'v2';
    if (!sample || !exists(sample)) return { ok:false, error:'sample not found: ' + sample };
    const taskId = 'mcp-' + Date.now();
    const traceDir = path.join(ROOT, 'traces', taskId);
    const r = await runTask({ taskId, sample, envVersion, cfg, traceDir });
    const a = await analyze(traceDir);
    // 网关这里是唯一让「结论」走出仓库的门口，所以 reviewRequired 必须跟着结论一起走。
    // 以前直接把 analysis.recommendations 原样返回：调用方无法区分「已确认」与
    // 「只是被列出来了」，而 config/policy.json 里那句 reviewRequired: true 也就没人消费。
    // 策略文件读不到时按 deny 处理（reviewOutcome 的 policy_loaded:false），不按放行。
    let policy = null;
    try { policy = await loadPolicy(POLICY_FILE); } catch { policy = null; }
    const review = reviewOutcome(a.analysis, policy);
    return { ok:true, taskId, status: r.status, total_events: r.summary.total_events, missing_apis: r.summary.missing_apis, recommendations: review.decisions, review };
  }
  // 其余：转发 REA 网关；未配置时返回可读提示而不是硬错误
  const entry = await reaEntry();
  if (!entry || !exists(entry)) {
    return { ok:false, error:'REA gateway not configured', hint:'set REA_LITE_PROXY or rea.gatewayEntry in config/local.json' };
  }
  return reaCall(toolName, args);
}

// ---- stdio JSON-RPC 主循环 ----
let buf = '';
const toolMap = new Map(TOOLS.map(t => [t.name, t]));

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i+1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    handle(msg).then((resp) => {
      if (resp) process.stdout.write(JSON.stringify(resp) + '\n');
    });
  }
});

async function handle(msg) {
  if (msg.method === 'initialize') {
    return { jsonrpc:'2.0', id: msg.id, result: {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'js-runtime-lab', version: '0.1.0' },
    } };
  }
  if (msg.method === 'notifications/initialized') return null;
  if (msg.method === 'tools/list') {
    return { jsonrpc:'2.0', id: msg.id, result: { tools: TOOLS } };
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params || {};
    try {
      let content;
      if (name === 'health_check') content = await healthCheck(args);
      else if (name === 'list_capabilities') {
        const st = loadState();
        content = Object.keys(GROUPS).map((g) => ({ group: g, desc: GROUPS[g], enabled: g === 'rea' || g === 'pcap' ? !!st[g] : (st.enabled || []).includes(g) }));
      }
      else if (name === 'activate_tool_group') {
        const st = loadState();
        const g = args.group;
        if (!(g in GROUPS)) return { jsonrpc:'2.0', id: msg.id, error: { code:-32602, message:'unknown group: ' + g } };
        if (g === 'rea' || g === 'pcap') st[g] = !!args.enabled;
        else {
          const set = new Set(st.enabled || []);
          if (args.enabled) set.add(g); else set.delete(g);
          st.enabled = [...set];
        }
        content = saveState(st);
      }
      else if (name === 'invoke_tool') content = await invokeTool(args.tool, args.arguments);
      else return { jsonrpc:'2.0', id: msg.id, error: { code:-32601, message:'unknown tool: ' + name } };
      return { jsonrpc:'2.0', id: msg.id, result: { content: [{ type:'text', text: JSON.stringify(content, null, 2) }], isError: false } };
    } catch (e) {
      return { jsonrpc:'2.0', id: msg.id, result: { content: [{ type:'text', text: 'error: ' + (e && e.message) }], isError: true } };
    }
  }
  if (msg.id != null) {
    return { jsonrpc:'2.0', id: msg.id, error: { code:-32601, message:'method not found: ' + msg.method } };
  }
  return null;
}

