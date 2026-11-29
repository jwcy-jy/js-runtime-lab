// 网络策略层（P3 / block 拦截）
//
// 职责边界（刻意收窄，只有一个）：
//   给定 mode、目标 host、allowHosts，判定这次出站该放行还是该拒绝；
//   并为「拒绝」产出两样东西 —— 一份审计 details、一个可抛出的错误对象。
//
// 它不做的事，一处也不做：
//   · 不碰 globalThis，不探测环境里有没有 XMLHttpRequest（那是钩子层的事）；
//   · 不写 trace 文件、不调 emit（调用方负责把审计 details 落下去）；
//   · 不计数、不打日志（统计归 net-observer 的 stats）。
//
// 这样 fetch 与 XHR 两条路径只需要各自调用一次 decide()，判定规则永远只有一份。
// 判定规则的唯一真相在这里，钩子只负责「在正确的时机调用它」。

export const BLOCK_CODE = 'JRL_NET_BLOCKED';

/**
 * 归一化 host 白名单：转小写、去空格、丢掉空项。
 * @param {string[]|string|undefined|null} list
 * @returns {string[]}
 */
export function normalizeHosts(list) {
  if (!list) return [];
  const arr = Array.isArray(list) ? list : String(list).split(',');
  const out = [];
  for (const item of arr) {
    const h = String(item == null ? '' : item).trim().toLowerCase();
    if (h) out.push(h);
  }
  return out;
}

/**
 * host 是否落在白名单内。精确匹配，或作为子域匹配（api.example.com 命中 example.com）。
 * 空白名单一律不命中 —— 「没配白名单」不等于「全都放行」。
 * @param {string|undefined|null} host
 * @param {string[]} normalizedAllowHosts
 * @returns {boolean}
 */
export function isHostAllowed(host, normalizedAllowHosts) {
  const allow = normalizedAllowHosts || [];
  if (!allow.length) return false;
  const h = String(host || '').toLowerCase();
  const bare = h.split(':')[0];
  for (const a of allow) {
    if (h === a || bare === a) return true;
    if (h.endsWith('.' + a) || bare.endsWith('.' + a)) return true;
  }
  return false;
}

/**
 * 唯一的判定入口。
 * @param {{mode?: string, host?: string, allowHosts?: string[]}} input
 * @returns {{action: 'allow'|'deny', mode: string, host: string, reason: string}}
 */
export function decide(input) {
  const o = input || {};
  const mode = String(o.mode || 'observe').toLowerCase();
  const host = String(o.host || '');
  if (mode !== 'block') {
    return { action: 'allow', mode, host, reason: 'mode_not_block' };
  }
  const allow = o.allowHosts || [];
  if (!allow.length) {
    return { action: 'deny', mode, host, reason: 'allowlist_empty' };
  }
  if (isHostAllowed(host, allow)) {
    return { action: 'allow', mode, host, reason: 'host_allowlisted' };
  }
  return { action: 'deny', mode, host, reason: 'host_not_allowlisted' };
}

/**
 * 造一个可抛出的拦截错误。
 * code 固定为 JRL_NET_BLOCKED，调用方据此走自己的错误分支；
 * cause 里带上人话原因，at 是拦截时刻（毫秒），与审计事件同一个时间点。
 * @param {{host?: string, url?: string, method?: string}} rec
 * @param {number} at
 * @param {string} [reason]
 * @returns {Error}
 */
export function buildBlockError(rec, at, reason) {
  const r = rec || {};
  const host = r.host || '(unknown)';
  const err = new TypeError('fetch failed: blocked by net policy');
  err.code = BLOCK_CODE;
  err.host = host;
  err.at = at;
  err.cause = new Error('host "' + host + '" is not in net.allowHosts' + (reason ? ' (' + reason + ')' : ''));
  return err;
}

/**
 * 生成拦截审计的 details。调用方必须在抛错之前把它交给 emit。
 * 显式写 action 与 at，不依赖 emit 实现隐式补时间戳 —— 换一个 emit 就丢审计，那不算审计。
 * @param {{host?: string, url?: string, method?: string}} rec
 * @param {number} at
 * @param {{mode?: string, reason?: string, durationMs?: number}} [extra]
 * @returns {object}
 */
export function auditBlocked(rec, at, extra) {
  const r = rec || {};
  const e = extra || {};
  return {
    action: 'blocked',
    at,
    mode: e.mode || 'block',
    reason: e.reason || 'host_not_allowlisted',
    host: r.host || '',
    method: r.method || '',
    url: r.url || '',
    transport: 'denied',
    blocked: true,
    status_code: 0,
    duration_ms: Number(e.durationMs) || 0,
  };
}
