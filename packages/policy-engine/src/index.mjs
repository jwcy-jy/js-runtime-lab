// 策略引擎：审核 AI 补环境建议，决定放行/拒绝/需人工复核。

import { readFile } from "node:fs/promises";
import { AnalysisSchema } from "../../trace-schema/src/index.mjs";

let DEFAULT_POLICY = null;

export async function loadPolicy(file) {
  const raw = await readFile(file, 'utf8');
  const p = JSON.parse(raw);
  DEFAULT_POLICY = p;
  return p;
}

export function setPolicy(policy) { DEFAULT_POLICY = policy; }

export function getPolicy() { return DEFAULT_POLICY; }

// 判断单个推荐动作是否被允许。
export function isAllowed(action, policy = DEFAULT_POLICY) {
  if (!policy) return false;
  return (policy.allow || []).includes(action);
}

// 审核一份分析结果（AnalysisSchema 形状）。返回 { pass, reviewRequired, decisions }。
export function reviewAnalysis(analysis, policy = DEFAULT_POLICY) {
  const parsed = AnalysisSchema.parse(analysis);
  const decisions = parsed.recommendations.map((rec) => {
    const allowed = isAllowed(rec.action, policy);
    return {
      ...rec,
      verdict: allowed ? 'allow' : 'deny',
      review: policy ? policy.reviewRequired : true,
    };
  });
  const hasDeny = decisions.some((d) => d.verdict === 'deny');
  return {
    pass: !hasDeny,
    reviewRequired: policy ? policy.reviewRequired : true,
    decisions,
  };
}

// 敏感键脱敏兜底。
export function sensitiveKeys(policy = DEFAULT_POLICY) {
  return (policy && policy.sensitiveKeys) || [];
}

// 裁决出口：把 reviewAnalysis() 的结果包成「能不能照着做」的样子。
//
// 网关（apps/mcp-server/src/index.mjs）曾经把 analysis.recommendations 原样返回，
// 于是 reviewRequired: true 只是配置里的一个字段，谁都看不见它。
// 这里把它变成输出的一部分，并且钉死一件事：applied 恒为 false。
// 这个包负责裁决，不负责应用 —— 建议进白名单要走人，不走这里。
// policy 没加载时一律判 deny（不是放行）：读不到策略不等于没有策略。
export function reviewOutcome(analysis, policy = DEFAULT_POLICY) {
  const review = reviewAnalysis(analysis, policy);
  const decisions = review.decisions;
  const allowed = decisions.filter((d) => d.verdict === 'allow').length;
  let notice = null;
  if (!policy) {
    notice = 'no policy loaded: every recommendation is unclassified and treated as deny';
  } else if (review.reviewRequired) {
    notice = 'reviewRequired: true -- nothing here has been applied; confirm before touching the env whitelist';
  }
  return {
    policy_loaded: !!policy,
    pass: review.pass,
    reviewRequired: review.reviewRequired,
    applied: false,
    allowed,
    denied: decisions.length - allowed,
    decisions,
    notice,
  };
}
