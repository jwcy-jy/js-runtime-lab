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

  observations.push('共 ' + events.length + ' 个事件；' + summary.missing_apis.length + ' 个缺失 API。');
  if (summary.truncated) observations.push('trace 被截断（超上限），结论可能不完整。');

  for (const [key, meta] of Object.entries(missing)) {
    const [target, property] = key.split('.');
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
