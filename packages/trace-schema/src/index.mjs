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

export function redact(value, sensitiveKeys) {
  const str = String(value);
  const re = new RegExp("(" + sensitiveKeys.join("|") + ")", "i");
  if (re.test(str)) return "[REDACTED]";
  return str;
}
