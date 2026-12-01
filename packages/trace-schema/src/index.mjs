// 轻量 schema：零第三方依赖（不引 zod），提供与 zod 风格兼容的 .parse 形状校验。

export const EVENT_TYPES = [
  "property_read", "property_write", "function_call",
  "missing_api", "exception", "environment_check",
  // P2 网络观测（observe 模式下仅记录）
  "network_request", "network_response"
];

export const STATUS = ["observed", "missing", "blocked", "error"];

export const TASK_STATUS = ["completed", "failed", "timeout", "resource_limit", "cancelled"];

function fail(msg) { const e = new Error('SchemaError: ' + msg); e.code = 'SCHEMA'; throw e; }

export const TraceEventSchema = {
  parse(e) {
    if (!e || typeof e !== 'object') fail('event not object');
    if (typeof e.target !== 'string') fail('target must be string');
    if (typeof e.property !== 'string') fail('property must be string');
    if (!EVENT_TYPES.includes(e.type)) fail('bad event type: ' + e.type);
    if (!STATUS.includes(e.status)) fail('bad status: ' + e.status);
    return e;
  },
};

export const TraceSummarySchema = { parse(s) { return s; } };
export const TaskResultSchema = { parse(r) { return r; } };

const ACTIONS = ['add_mock_property','add_mock_method','add_mock_object','add_test_fixture'];
const RISKS = ['low','medium','high'];

export const AnalysisSchema = {
  parse(a) {
    if (!a || typeof a !== 'object') fail('analysis not object');
    if (!Array.isArray(a.observations)) fail('observations must be array');
    if (!Array.isArray(a.derivations)) fail('derivations must be array');
    if (!Array.isArray(a.inferences)) fail('inferences must be array');
    if (!Array.isArray(a.recommendations)) fail('recommendations must be array');
    for (const r of a.recommendations) {
      if (typeof r.target !== 'string') fail('rec.target string');
      if (typeof r.property !== 'string') fail('rec.property string');
      if (!ACTIONS.includes(r.action)) fail('bad action: ' + r.action);
      if (!RISKS.includes(r.risk)) fail('bad risk: ' + r.risk);
      if (typeof r.requires_validation !== 'boolean') fail('requires_validation bool');
    }
    return a;
  },
};

/**
 * 把正则元字符转义成字面量。sensitiveKeys 来自配置文件，里面出现 . * ( ) 是常态。
 */
function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const REDACT_MASK = "[REDACTED]";

/**
 * 按 key 打码：只替换 key 后面的那个值，不吞整串。
 *
 * 旧实现把未转义的 key 拼进 RegExp 且命中即整串替换，两个后果都是审计事故：
 *   - key 里带元字符直接抛 SyntaxError（redact("a(b", ["a("])）；
 *   - sensitiveKeys 为空数组时正则为 "()"，恒真，任何字符串都变成 [REDACTED]。
 * 空 key 表表示「没有敏感词」，此时原样返回，不做任何替换。
 *
 * @param {unknown} value
 * @param {string[]} sensitiveKeys
 * @returns {string}
 */
export function redact(value, sensitiveKeys) {
  const str = String(value);
  const keys = (Array.isArray(sensitiveKeys) ? sensitiveKeys : [])
    .map((k) => (k == null ? "" : String(k).trim()))
    .filter((k) => k.length > 0);
  if (!keys.length) return str;

  let out = str;
  for (const key of keys) {
    const escaped = escapeRegExp(key);
    // key 之后紧跟 = 或 : 时只把值打码，保留 key 名与周围文本。
    // 值有两种写法：带引号（可能含空格）与裸值（到空白 / 分号 / 逗号为止）。
    // 引号一律写成 \x22 / \x27，避免源码里出现裸引号把自己拼坏。
    const pair = new RegExp(
      "(" + escaped + "\\s*[=:]\\s*)(?:([\\x22\\x27])([\\s\\S]*?)\\2|([^\\s;&,]+))",
      "gi",
    );
    out = out.replace(pair, (_m, head) => head + REDACT_MASK);
  }
  return out;
}
