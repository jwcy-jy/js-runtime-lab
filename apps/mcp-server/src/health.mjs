// REA 状态报告：把「能连上」与「连上了并且真答了」分开。
//
// 这个文件存在的原因是一个具体的谎：health_check 曾经无条件写死
//   toolCount: '66 (gateway)'、serverInfo: { name: 'rea-lite', version: '6.5.0' }
// 而网关自己的 data/tools-model.json 里 tools 长度是 207。版本号碰巧对，
// 数字是错的 —— 错的数字比没有数字更难发现，因为它是"具体的"。
// 同时每调一次健康检查就真起一次 MCP 会话跑 list_strings 探活，实测 3.1–3.4 s：
// 高频调用的健康检查不该有这种代价，也不该把"探活成功"当成"工具数"的来源。
//
// 所以：默认不探活（available: null，明确说没探），工具数从生成物里读，
// 探活变成显式参数。available 为 null 而不是 false —— "没查" 与 "查了不通" 是两件事。

import fs from 'node:fs';
import path from 'node:path';

/** 从 data/tools-model.json（生成物，git-ignored）读工具数；读不到就返回 null，不编数。 */
export function readToolModel(root) {
  const file = path.join(root, 'data', 'tools-model.json');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  let m;
  try { m = JSON.parse(raw); } catch { return null; }
  const fromTools = Array.isArray(m && m.tools) ? m.tools.length : null;
  const fromCount = m && Number.isInteger(m.toolCount) ? m.toolCount : null;
  const toolCount = fromTools !== null ? fromTools : fromCount;
  if (toolCount === null) return null;
  return {
    toolCount,
    source: 'data/tools-model.json',
    generatedAt: (m && (m.generatedAt || m.generated_at)) || null,
  };
}

/**
 * 组装 rea 段。
 * probe: null/undefined = 本次没探活；{ ok:true, result } / { ok:false, error } = 探过了。
 */
export function reaStatus({ entry, node, entryExists, model, probe }) {
  const configured = !!entry;
  const resolvable = configured && !!node && entryExists === true;
  const out = {
    configured,
    entry: entry || null,
    resolvable,
    probed: probe != null,
    available: null,
    toolCount: model ? model.toolCount : null,
    toolCountSource: model ? model.source : null,
    toolCountGeneratedAt: model ? model.generatedAt : null,
    serverInfo: null,
  };
  if (!configured) {
    out.note = 'REA gateway not resolved; set REA_LITE_PROXY or rea.gatewayEntry to enable.';
    out.available = false;
    return out;
  }
  if (!resolvable) {
    out.note = node ? 'REA gateway entry does not exist on disk.' : 'no Node binary resolved, cannot start the REA gateway.';
    out.available = false;
    return out;
  }
  if (probe == null) {
    // 关键：不探就不说 available。写 true 等于替一次没做的调用背书。
    out.note = 'not probed; pass {"probe":true} to run a real list_strings call (costs 3-4 s).';
    return out;
  }
  if (probe.ok) {
    out.available = true;
    const info = probe.result && probe.result.serverInfo;
    if (info && typeof info === 'object') out.serverInfo = { name: info.name, version: info.version };
    if (!model) out.toolCountSource = 'probe (no data/tools-model.json; count unknown)';
  } else {
    out.available = false;
    out.error = String(probe.error || 'rea call failed');
  }
  return out;
}
