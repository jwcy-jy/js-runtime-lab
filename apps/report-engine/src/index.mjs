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
  // 报告的第一屏就要能看出"这份数据自己合规吗"。缺字段的 summary 照样渲染，
  // 但必须自己说出来 —— 否则读者会把空白当成"没有缺失"。
  if (summary.contract_ok === false) {
    L.push('- ⚠ summary 不符合契约：这些结论来自一份自己就不合规的 trace，需用新的 trace 复核');
    for (const p of (summary.contract_problems || [])) L.push('  - ' + p);
  }
  // 归属分布放在观察之前：读者先要知道"这些结论是谁得出的"，再看结论。
  // 样本自己读的 API 才是补环境目标，库读出来的多半是副作用。
  const callers = summary.callers || {};
  const callerKeys = Object.keys(callers);
  if (callerKeys.length) {
    L.push('');
    L.push('## 调用归属（caller）');
    const sorted = callerKeys.sort((a, b) => callers[b] - callers[a]);
    for (const k of sorted.slice(0, 8)) L.push('- ' + k + '：' + callers[k] + ' 个事件');
    if (sorted.length > 8) L.push('- 其余 ' + (sorted.length - 8) + ' 个来源略');
    if (callers['<none>']) L.push('- ⚠ ' + callers['<none>'] + ' 个事件没有归属，来自 caller 字段出现之前写的 trace');
    L.push('');
    L.push('以 shim: 开头的是垫片自己发出的（例如网络观测在 passthrough 下的还原）；'
      + '样本没直接读却出现的 API，先确认是不是库在读。');
  }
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
    L.push('- ' + r.target + '.' + r.property + ' 到 ' + r.action + '（风险 ' + r.risk + '，需验证 ' + (r.requires_validation ? '是' : '否') + '）'
      + (r.callers && r.callers.length ? '｜读取方：' + r.callers.join('、') : '')
      + (r.only_library_reads ? '｜只有库在读，先确认样本是否真需要' : ''));
  }
  const net = summary.net;
  if (net && net.mode && net.mode !== 'off') {
    L.push('');
    L.push('## 网络观测（P2）');
    L.push('');
    L.push('- 模式：' + net.mode + (net.passthrough ? '（真发包）' : '（合成响应，未真发包）'));
    L.push('- 出站请求：' + net.requests + ' 次');
    L.push('- 合成响应：' + net.synthesized + '，真发出去：' + net.passedThrough + '，被拒：' + net.blocked + '，错误：' + net.errors);
    if (net.truncated) L.push('- ⚠ 请求数超过 maxRequests，后续记录被截断。');
    if (net.hosts && net.hosts.length) {
      L.push('- 目标主机：');
      for (const h of net.hosts) L.push('  - ' + h);
    } else {
      L.push('- 目标主机：_无出站请求_');
    }
  }

  const out = outDir + '/report-' + taskId + '.md';
  await writeFile(out, L.join('\n') + '\n', 'utf8');
  return out;
}
