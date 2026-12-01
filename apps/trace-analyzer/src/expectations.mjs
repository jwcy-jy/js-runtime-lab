// B7：预期失败的机制声明。
//
// 「这个样本失败是设计使然」不能只写在注释里。注释没有断言：谁都可以往上加一行，
// 而真失败发生时也没有任何东西会拦住它。这里把声明变成可判定的机制谓词：
//
//   全部谓词同时命中         -> expected_failure（run-one 退出码 3）
//   声明了但谓词对不上       -> unexpected_failure（退出码 1）并逐条打印差异
//   声明了却跑成 completed   -> unexpected_pass（退出码 1）
//
// 所以「谁防止把真失败标成预期失败」的答案是谓词本身。只读 status 的声明不算机制
// —— 换一个原因失败，status 一样是 failed —— 因此 validateExpectations 强制
// 每条声明至少有一个读 status 以外字段的谓词（见 docs/TODO.md B7）。

const OPS = new Set(['equals', 'not_equals', 'gt', 'gte', 'lt', 'lte', 'includes', 'matches', 'present', 'absent']);

// 谓词能读的字段是一份白名单，不是「summary 与 result 里有什么就读什么」：
// 允许读任意路径的话，声明可以被写成只依赖某个恰好今天成立的镜像字段，
// 明天它悄悄变了，声明照样「命中」。
export const READABLE = [
  'status',
  'sandbox',
  'exit_code',
  'timed_out',
  'spawn_denied',
  'spawn_by_reason',
  'total_events',
  'error_text',
  'exceptions_count',
  'callers',
];

function sameValue(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a && b && typeof a === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

// 一条视图 = summary + result + events 里能作为判据的那部分。
// 不把整个 summary 摊平：视图越小，声明能依赖的巧合就越少。
export function buildView({ summary, result, events }) {
  const s = summary || {};
  const r = result || {};
  const spawn = s.spawn || {};
  const denied = typeof s.spawn_denied === 'number' ? s.spawn_denied : spawn.denied;
  return {
    status: s.status,
    sandbox: s.sandbox,
    exit_code: typeof s.exit_code === 'number' ? s.exit_code : r.exit_code,
    timed_out: s.timed_out === true,
    spawn_denied: typeof denied === 'number' ? denied : 0,
    spawn_by_reason: spawn.byReason || {},
    total_events: typeof s.total_events === 'number' ? s.total_events : (Array.isArray(events) ? events.length : 0),
    error_text: typeof r.error === 'string' ? r.error : '',
    // null 表示「这份 summary 没带 exceptions 字段」，与「带了但为空」不是同一件事，
    // 所以这里不做兜底成 0 —— 未知不能冒充零。
    exceptions_count: Array.isArray(s.exceptions) ? s.exceptions.length : null,
    callers: s.callers || {},
  };
}

function readPath(view, dotted) {
  let cur = view;
  for (const part of String(dotted).split('.')) {
    if (cur === null || cur === undefined) return { found: false, value: undefined };
    if (typeof cur !== 'object') return { found: false, value: undefined };
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return { found: false, value: undefined };
    cur = cur[part];
  }
  return { found: true, value: cur };
}

function checkOne(pred, view) {
  const got = readPath(view, pred.path);
  const actual = got.value;
  const base = { path: pred.path, op: pred.op, expected: pred.value, actual, found: got.found };
  switch (pred.op) {
    case 'present':
      return Object.assign(base, { ok: got.found && actual !== null, reason: got.found && actual !== null ? '' : 'field is absent or null' });
    case 'absent':
      return Object.assign(base, { ok: !(got.found && actual !== null), reason: '' });
    case 'equals':
      return Object.assign(base, { ok: got.found && sameValue(actual, pred.value), reason: got.found ? '' : 'field is absent' });
    case 'not_equals':
      return Object.assign(base, { ok: got.found && !sameValue(actual, pred.value), reason: got.found ? '' : 'field is absent' });
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (typeof actual !== 'number') return Object.assign(base, { ok: false, reason: 'actual is not a number' });
      if (typeof pred.value !== 'number') return Object.assign(base, { ok: false, reason: 'expected value is not a number' });
      const ok = pred.op === 'gt' ? actual > pred.value
        : pred.op === 'gte' ? actual >= pred.value
          : pred.op === 'lt' ? actual < pred.value
            : actual <= pred.value;
      return Object.assign(base, { ok, reason: '' });
    }
    case 'includes': {
      if (typeof actual === 'string') return Object.assign(base, { ok: actual.includes(String(pred.value)), reason: '' });
      if (Array.isArray(actual)) return Object.assign(base, { ok: actual.some((x) => sameValue(x, pred.value)), reason: '' });
      return Object.assign(base, { ok: false, reason: 'actual is neither a string nor an array' });
    }
    case 'matches': {
      if (typeof actual !== 'string') return Object.assign(base, { ok: false, reason: 'actual is not a string' });
      let re;
      try { re = new RegExp(String(pred.value)); } catch (e) { return Object.assign(base, { ok: false, reason: 'expected value is not a valid regex: ' + e.message }); }
      return Object.assign(base, { ok: re.test(actual), reason: '' });
    }
    default:
      return Object.assign(base, { ok: false, reason: 'unsupported op: ' + pred.op });
  }
}

export function parseExpectations(text) {
  const doc = JSON.parse(text);
  return doc && typeof doc === 'object' ? doc : { samples: {} };
}

export function expectationFor(table, sample) {
  const samples = (table && table.samples) || {};
  const name = String(sample).replace(/\\/g, '/').split('/').pop();
  return samples[name] || null;
}

export function evaluate(expectation, view) {
  const mechanism = (expectation && Array.isArray(expectation.mechanism)) ? expectation.mechanism : [];
  const results = mechanism.map((p) => checkOne(p, view));
  const failures = results.filter((r) => !r.ok);
  let outcome;
  if (!expectation) {
    outcome = view.status === 'completed' ? 'no_expectation' : 'unexpected_failure';
  } else if (view.status === 'completed') {
    // 声明为「预期失败」的样本跑成了 completed：不是好消息，是这条声明失准了。
    outcome = 'unexpected_pass';
  } else if (mechanism.length === 0) {
    outcome = 'unexpected_failure';
  } else if (failures.length === 0) {
    outcome = 'expected_failure';
  } else {
    outcome = 'unexpected_failure';
  }
  return {
    declared: !!expectation,
    has_mechanism: mechanism.length > 0,
    outcome,
    why: expectation ? expectation.why || '' : '',
    disconfirmed_by: expectation ? expectation.disconfirmed_by || '' : '',
    results,
    failures,
  };
}

// 静态校验：结构、白名单、以及「只读 status 不算机制」。
// 返回问题清单而不是抛异常 —— 调用方是脚本，要把所有问题一次列全。
export function validateExpectations(table) {
  const problems = [];
  if (!table || typeof table !== 'object' || Array.isArray(table)) return ['expectations: top level must be an object'];
  const samples = table.samples;
  if (!samples || typeof samples !== 'object' || Array.isArray(samples)) {
    return ['expectations.samples: must be an object keyed by sample file name'];
  }
  for (const [name, e] of Object.entries(samples)) {
    const at = 'expectations.samples[' + name + ']';
    if (!name.endsWith('.mjs')) problems.push(at + ': key must be a .mjs file name');
    if (!e || typeof e !== 'object' || Array.isArray(e)) { problems.push(at + ': must be an object'); continue; }
    if (typeof e.why !== 'string' || !e.why.trim()) {
      problems.push(at + '.why: required -- a one-line mechanism, not ' + JSON.stringify('it fails'));
    }
    if (typeof e.disconfirmed_by !== 'string' || !e.disconfirmed_by.trim()) {
      problems.push(at + '.disconfirmed_by: required -- say what observation would show this expectation is wrong');
    }
    const mechanism = e.mechanism;
    if (!Array.isArray(mechanism) || mechanism.length === 0) {
      problems.push(at + '.mechanism: at least one predicate is required; a status-only expectation is a label, not a mechanism');
      continue;
    }
    let nonStatus = 0;
    mechanism.forEach((p, i) => {
      const pat = at + '.mechanism[' + i + ']';
      if (!p || typeof p !== 'object' || Array.isArray(p)) { problems.push(pat + ': must be an object'); return; }
      // 白名单按根字段判：spawn_by_reason.mode_deny 属于 spawn_by_reason 这一个根。
      // 放行整条路径字面量会让「多写一层就能读到别的东西」变成默认行为。
      const root = String(p.path).split('.')[0];
      if (!READABLE.includes(root)) {
        problems.push(pat + '.path: ' + JSON.stringify(p.path) + ' is not readable by an expectation (allowed roots: ' + READABLE.join(', ') + ')');
      }
      if (!OPS.has(p.op)) {
        problems.push(pat + '.op: ' + JSON.stringify(p.op) + ' is not supported (allowed: ' + Array.from(OPS).join(', ') + ')');
      }
      if (p.op !== 'present' && p.op !== 'absent' && !Object.prototype.hasOwnProperty.call(p, 'value')) {
        problems.push(pat + '.value: required for op ' + String(p.op));
      }
      if (p.path !== 'status') nonStatus++;
    });
    if (nonStatus === 0) {
      problems.push(at + '.mechanism: reads only status; a sample that fails for a different reason would still match, so this declaration would hide real failures');
    }
  }
  return problems;
}
