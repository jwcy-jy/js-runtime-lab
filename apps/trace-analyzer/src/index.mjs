// Trace Analyzer：读取 events.jsonl + summary.json，产出 observations/derivations/inferences
// 与补环境 recommendations（target/property/action/risk/requires_validation）。

import { readFile } from "node:fs/promises";
import { AnalysisSchema } from "../../../packages/trace-schema/src/index.mjs";

export async function analyze(traceDir) {
  const events = await readJsonl(traceDir + '/events.jsonl');
  const summary = JSON.parse(await readFile(traceDir + '/summary.json', 'utf8'));

  const missing = groupMissing(events);
  const observations = [];
  const derivations = [];
  const inferences = [];
  const recommendations = [];

  // summary.json 是磁盘文件：可能来自旧版本任务、被截断、被手工编辑。
  // 分析器不能因为输入缺字段就崩 —— 那会把「数据不全」伪装成「样本异常」。
  const missingApis = Array.isArray(summary.missing_apis) ? summary.missing_apis : [];
  observations.push('共 ' + events.length + ' 个事件；' + missingApis.length + ' 个缺失 API。');
  if (!Array.isArray(summary.missing_apis)) {
    observations.push('summary.missing_apis 缺失或不是数组，已按空处理；结论可能不完整。');
  }
  if (summary.truncated) observations.push('trace 被截断（超上限），结论可能不完整。');

  for (const [key, meta] of Object.entries(missing)) {
    // 属性名本身可能带点（location.host.name 之类），只能切第一个点。
    const dot = key.indexOf('.');
    const target = dot === -1 ? key : key.slice(0, dot);
    const property = dot === -1 ? '' : key.slice(dot + 1);
    observations.push('缺失 ' + key + '：被读取 ' + meta.count + ' 次。');
    derivations.push('样本依赖 ' + key + '，但当前 ' + summary.env_version + ' 环境未提供。');
    inferences.push(key + ' 是补环境候选。');
    const isMethod = meta.types.some(t => t === 'function_call');
    recommendations.push({
      target,
      property,
      action: isMethod ? 'add_mock_method' : 'add_mock_property',
      risk: meta.count > 3 ? 'high' : 'low',
      requires_validation: true,
    });
  }

  const analysis = AnalysisSchema.parse({ observations, derivations, inferences, recommendations });
  return { summary, analysis } ;
}

async function readJsonl(file) {
  try {
    const raw = await readFile(file, 'utf8');
    return raw.split('\n').filter(Boolean).map(l => JSON.parse(l));
  } catch { return []; }
}

function groupMissing(events) {
  const map = {};
  for (const e of events) {
    if (e.status !== 'missing') continue;
    const key = e.target + '.' + e.property;
    if (!map[key]) map[key] = { count: 0, types: [] };
    map[key].count++;
    if (!map[key].types.includes(e.type)) map[key].types.push(e.type);
  }
  return map;
}
