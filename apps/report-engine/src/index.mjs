// Report Engine：把 summary.json + analysis 渲染成 Markdown 报告，落盘到 reports/。

import { writeFile, mkdir } from 'node:fs/promises';
import { enforcementFor, enforcementLabel } from '../../../packages/policy-engine/src/enforcement.mjs';

// summary 里这三个字段决定「这份报告描述的到底是不是一次受控执行」。
// runtime-host 一直在写它们（index.mjs:311-318），trace-schema 一直在校验它们，
// 但报告从来没渲染过 —— 于是读者只能默认「跑过了 = 在沙箱里跑过了」。
function renderSandbox(summary, L) {
  const sandbox = summary.sandbox;
  if (sandbox === undefined || sandbox === null) {
    L.push('- 沙箱：_未记录_（这份 summary 来自不写该字段的旧版本）');
  } else if (sandbox === 'unavailable') {
    L.push('- 沙箱：**unavailable** —— 本次运行没有任何 OS 级边界（既无 Job Object 也无命名空间），不是「在沙箱里跑过」');
  } else {
    L.push('- 沙箱：' + sandbox);
  }
  // Job Object 只是 Windows 的 provider。Linux 上是 bwrap 命名空间，那里 job_assigned
  // 永远是 false —— 照旧渲染成「⚠ 未挂上」会把一次正常的 bwrap 执行说成隔离失败。
  // 所以这一行只在这个 provider 上出现，其余平台读下面那条隔离行。
  if (sandbox !== 'bwrap') {
    const assigned = summary.job_assigned;
    if (assigned === true) L.push('- Job Object：已挂上（进程树随句柄关闭一起死）');
    else if (assigned === false) L.push('- Job Object：⚠ 未挂上 —— 子进程不受 ActiveProcessLimit / KILL_ON_JOB_CLOSE 约束');
    else L.push('- Job Object：_未记录_');
  }
  // isolation 是每个面「由谁保证」的声明：内核/命名空间给的，还是只装了钩子。
  // 旧 trace 没有这个字段，所以要写成「未记录」而不是「已隔离」。
  const iso = summary.isolation;
  if (iso && typeof iso === 'object') {
    L.push('- 隔离：写=' + iso.write + '｜进程树=' + iso.pid + '｜网络=' + iso.net + '｜内存=' + iso.memory);
    if (iso.net === 'hooks-only') L.push('  - 网络那一面只有观测钩子，不是内核断网：出站仍会真发出去，只是被记录。');
    if (iso.memory === 'unsupported') L.push('  - 内存上限这次没有生效（拿不到 cgroup），不要按「内存被封顶」读结论。');
  } else {
    L.push('- 隔离：_未记录_（这份 summary 没有 isolation 字段，别把它读成已隔离）');
  }
  const over = summary.oversize_events;
  if (typeof over === 'number') {
    L.push('- 超限事件：' + over + ' 个' + (over > 0 ? '（单事件超过字节上限，已在子进程换成标记行，不是丢失）' : ''));
  } else {
    L.push('- 超限事件：_未统计_');
  }
}

export async function renderReport({ taskId, summary, analysis, outDir, review }) {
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
  renderSandbox(summary, L);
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
  // A5：每条动作后面必须写清谁在拦。以前 `deny` 只活在 README 的散文里，
  // 报告读者没有理由知道它没有执行者。表与 README 读同一份 ENFORCEMENT，措辞不会漂。
  L.push('');
  L.push('## 执行归属（enforced-by / declared-only）');
  L.push('');
  if (!review) {
    L.push('_本报告没有做策略裁决（调用方未传 review）。没有裁决不等于放行，也不等于拒绝。_');
  } else {
    L.push('- 策略文件：' + (review.policy_loaded ? '已加载' : '**未加载**（读不到策略不等于没有策略，全部按 deny 处理）'));
    L.push('- 放行 / 拒绝：' + review.allowed + ' / ' + review.denied);
    L.push('- 已应用：否（这个包里 `applied` 恒为 false —— 它只裁决，不落地）');
    if (review.notice) L.push('- 提示：' + review.notice);
  }
  L.push('');
  L.push('| 动作 | 裁决 | 谁在拦 |');
  L.push('| --- | --- | --- |');
  const decisions = (review && review.decisions) || [];
  const byAction = new Map();
  for (const d of decisions) if (!byAction.has(d.action)) byAction.set(d.action, d.verdict);
  for (const r of analysis.recommendations) {
    if (byAction.has(r.action)) continue;
    byAction.set(r.action, '未裁决');
  }
  if (!byAction.size) L.push('| _无建议_ | — | — |');
  for (const [action, verdict] of byAction) {
    const e = enforcementFor(action);
    const label = enforcementLabel(action);
    L.push('| `' + action + '` | ' + verdict + ' | ' + label + (e.where ? '（`' + e.where + '`）' : '') + ' |');
  }
  // 策略里声明过的动作单独一张表：读者最常见的误解是「allow / deny 有人按它执行」，
  // 而实际上 deny 只是审计口径。两张表都在，才看得清哪一条真有执行者。
  const declared = (review && review.declared) || null;
  if (declared && (declared.allow.length || declared.deny.length)) {
    L.push('');
    L.push('### 策略里声明过的动作');
    L.push('');
    L.push('| 动作 | 策略声明 | 谁在拦 |');
    L.push('| --- | --- | --- |');
    for (const a of declared.allow) L.push('| `' + a + '` | allow | ' + enforcementLabel(a) + ' |');
    for (const a of declared.deny) L.push('| `' + a + '` | deny | ' + enforcementLabel(a) + ' |');
  }
  L.push('');
  L.push('`enforced-by` = 真有一处在拦；`declared-only` = 只有名字，没有执行者。'
    + '补环境动作全部是 declared-only：没有东西会自动改白名单，改白名单要走人。');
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
