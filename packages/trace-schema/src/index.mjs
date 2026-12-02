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
    // caller 缺失时不许沉默：一条没有归属的事件，读 trace 的人和没有它时一样只能猜。
    // 允许写成 'unattributed'，那是观测方明确表态"这一条认不出调用方"，与"忘了带"是两件事。
    if (typeof e.caller !== 'string' || e.caller.length === 0) fail('caller must be a non-empty string');
    return e;
  },
};

const isStr = (v) => typeof v === 'string';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isBool = (v) => typeof v === 'boolean';
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isUnique = (v) => !Array.isArray(v) || new Set(v).size === v.length;

/**
 * summary.json 的契约。
 *
 * 以前这两个 schema 是 parse(s) { return s; } 的空壳：写得出来、写得缺字段、
 * 写错类型都不报。后果不是"少一个字段"，而是下游各自兜空 —— 兜空等于替样本
 * 宣布"这里没问题"（见 docs/TODO.md B6）。字段清单来自
 * apps/runtime-host/src/index.mjs 的 summary 字面量；改那边就要改这里。
 */
export const TraceSummarySchema = {
  parse(s) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) fail('summary not object');
    if (!isStr(s.task_id) || !s.task_id) fail('summary.task_id must be a non-empty string');
    if (!isStr(s.env_version) || !s.env_version) fail('summary.env_version must be a non-empty string');
    if (!TASK_STATUS.includes(s.status)) fail('summary.status unknown: ' + s.status);
    for (const k of ['duration_ms', 'total_events', 'oversize_events', 'spawn_spawned', 'spawn_denied']) {
      if (!isNum(s[k])) fail('summary.' + k + ' must be a number');
    }
    if (!isCount(s.total_events)) fail('summary.total_events must be a non-negative integer');
    for (const k of ['truncated', 'timed_out', 'cancelled', 'job_assigned']) {
      if (k in s && !isBool(s[k])) fail('summary.' + k + ' must be a boolean');
    }
    for (const k of ['missing_apis', 'exceptions']) {
      if (!Array.isArray(s[k]) || !s[k].every(isStr)) fail('summary.' + k + ' must be a string array');
    }
    // 去重也是契约：同一项出现两次，补环境清单就会重复计数。
    // 顺序（"谁先被读"）无法只凭这个数组判定 —— 它由 events 决定，
    // 因此那一条在分析器里与 events 对账（见 apps/trace-analyzer/src/index.mjs）。
    if (!isUnique(s.missing_apis)) fail('summary.missing_apis must not contain duplicates');
    if (s.sandbox !== undefined && s.sandbox !== null && !isStr(s.sandbox)) fail('summary.sandbox must be a string');
    // 老 trace 没有这个字段，所以可缺省；写了就必须是样本文件名。
    // 没有它，复现声明只能按目录名猜样本 —— 猜中的那次会被当成证据。
    if (s.sample !== undefined && s.sample !== null && (!isStr(s.sample) || !s.sample)) {
      fail('summary.sample must be a non-empty file name when present');
    }
    // isolation 记录"每条承诺是谁给的"：内核/命名空间给的，还是只装了钩子。
    // 四个键必须都在 —— 少一个键的后果是读报告的人以为那一面没被考虑过，
    // 而实际上只是没写。老 trace 没有这个字段，所以整体可缺省。
    if (s.isolation !== undefined && s.isolation !== null) {
      if (typeof s.isolation !== 'object' || Array.isArray(s.isolation)) fail('summary.isolation must be an object');
      for (const k of ['write', 'pid', 'net', 'memory']) {
        if (!isStr(s.isolation[k]) || !s.isolation[k]) fail('summary.isolation.' + k + ' must be a non-empty string');
      }
    }
    // callers 是 { '文件@函数': 次数 }。存在时必须是真分布：这份映射用来判断
    // 「这条结论是样本读出来的还是库读出来的」，写成 {} 比没有更糟 —— 它看起来像
    // 已经确认过、没有任何来源。
    if (s.callers !== undefined && s.callers !== null) {
      if (typeof s.callers !== 'object' || Array.isArray(s.callers)) fail('summary.callers must be an object');
      for (const [k, v] of Object.entries(s.callers)) {
        if (!k) fail('summary.callers has an empty key');
        if (!isCount(v)) fail('summary.callers[' + k + '] must be a non-negative integer');
      }
      const attributed = Object.values(s.callers).reduce((a, b) => a + b, 0);
      // 事件可能不进 events 文件（超限 / 截断），所以只允许「归属数不超过事件数」。
      // 反过来说明这两个数不是同一次统计出来的。
      if (isCount(s.total_events) && attributed > s.total_events) {
        fail('summary.callers accounts for ' + attributed + ' events but total_events is ' + s.total_events);
      }
    }
    return s;
  },
};

/**
 * result.json 的契约：它是"这次运行到底发生了什么"的对外凭据。
 * summary_path / events_path 必须指得到东西，否则报告里的证据链是断的。
 */
export const TaskResultSchema = {
  parse(r) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) fail('result not object');
    if (!isStr(r.task_id) || !r.task_id) fail('result.task_id must be a non-empty string');
    if (!TASK_STATUS.includes(r.status)) fail('result.status unknown: ' + r.status);
    if (!isNum(r.exit_code) && r.exit_code !== null) fail('result.exit_code must be a number or null');
    for (const k of ['truncated', 'timed_out', 'cancelled']) {
      if (!isBool(r[k])) fail('result.' + k + ' must be a boolean');
    }
    for (const k of ['stdout', 'stderr']) {
      if (!isStr(r[k])) fail('result.' + k + ' must be a string');
    }
    for (const k of ['summary_path', 'events_path']) {
      if (!isStr(r[k]) || !r[k]) fail('result.' + k + ' must be a non-empty string');
    }
    if (r.error !== null && r.error !== undefined && !isStr(r.error)) fail('result.error must be a string or null');
    return r;
  },
};

/**
 * 不抛的契约体检：分析器读的是磁盘上的旧文件，崩掉会把"数据不全"伪装成
 * "样本异常"。返回问题清单（空数组 = 合规），由调用方决定是记一条观察还是拒绝。
 * @param {unknown} s
 * @returns {string[]}
 */
export function summaryProblems(s) {
  try { TraceSummarySchema.parse(s); return []; } catch (e) { return [String(e && e.message ? e.message : e)]; }
}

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
