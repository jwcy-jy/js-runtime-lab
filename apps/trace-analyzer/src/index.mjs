// Trace Analyzer：读取 events.jsonl + summary.json，产出 observations/derivations/inferences
// 与补环境 recommendations（target/property/action/risk/requires_validation）。

import { readFile } from "node:fs/promises";
import { AnalysisSchema, summaryProblems } from "../../../packages/trace-schema/src/index.mjs";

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
  // 契约体检的结论要进报告，不能只留在日志里：读报告的人看不见"这份 summary
  // 自己就不合规"，就会把缺失当成样本行为。不抛，因为这是运维侧的数据问题。
  const problems = summaryProblems(summary);
  for (const p of problems) observations.push('summary 不符合契约：' + p + '；据此得出的结论需要用新的 trace 复核。');
  // 顺序声明：missing_apis 是"首次读取顺序"。分析器按事件重算时若与它不一致，
  // 说明 summary 和 events 不是同一次运行写的 —— 这种 trace 不能当证据用。
  if (Array.isArray(summary.missing_apis)) {
    const fromEvents = Array.from(new Set(events.filter((e) => e.status === 'missing').map((e) => e.target + '.' + e.property)));
    const drift = fromEvents.length !== summary.missing_apis.length
      || fromEvents.some((k, i) => k !== summary.missing_apis[i]);
    if (drift) {
      observations.push('summary.missing_apis 与 events 对不上（' + summary.missing_apis.length + ' vs ' + fromEvents.length + '）：'
        + '这两个文件可能不是同一次运行写的，缺失清单以 events 为准。');
    }
  }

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
  // 回传时带上体检结论：报告要能自己声明"这份数据合规吗"，而不是由调用方再猜一次。
  return { summary: Object.assign({}, summary, { contract_ok: problems.length === 0, contract_problems: problems }), analysis };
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
