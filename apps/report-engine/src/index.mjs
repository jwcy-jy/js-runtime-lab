// Report Engine：把 summary.json + analysis 渲染成 Markdown 报告，落盘到 reports/。

import { writeFile, mkdir } from 'node:fs/promises';

export async function renderReport({ taskId, summary, analysis, outDir }) {
  await mkdir(outDir, { recursive: true });
  const L = [];
  L.push('# 补环境分析报告：' + taskId);
  L.push('');
  L.push('## 概览');
  L.push('- 状态：' + summary.status);
  L.push('- 环境版本：' + summary.env_version);
  L.push('- 事件数：' + summary.total_events);
  L.push('- 耗时：' + summary.duration_ms + ' ms');
  L.push('- 截断：' + (summary.truncated ? '是' : '否'));
  L.push('');
  L.push('## 观察（observations）');
  for (const o of analysis.observations) L.push('- ' + o);
  L.push('');
  L.push('## 推导（derivations）');
  for (const o of analysis.derivations) L.push('- ' + o);
  L.push('');
  L.push('## 推断（inferences）');
  for (const o of analysis.inferences) L.push('- ' + o);
  L.push('');
  L.push('## 补环境建议（recommendations）');
  if (!analysis.recommendations.length) L.push('_无_');
  for (const r of analysis.recommendations) {
    L.push('- ' + r.target + '.' + r.property + ' 到 ' + r.action + '（风险 ' + r.risk + '，需验证 ' + (r.requires_validation ? '是' : '否') + '）');
  }
  const out = outDir + '/report-' + taskId + '.md';
  await writeFile(out, L.join('\n') + '\n', 'utf8');
  return out;
}
