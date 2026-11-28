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
