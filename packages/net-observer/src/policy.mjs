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
 * @param {{mode?: string, host?: string, allowHosts?: string[], allowLoopback?: boolean}} input
 * @returns {{action: 'allow'|'deny', mode: string, host: string, reason: string}}
 */
export function decide(input) {
  const o = input || {};
  const mode = String(o.mode || 'observe').toLowerCase();
  const host = String(o.host || '');
  if (mode !== 'block') {
    return { action: 'allow', mode, host, reason: 'mode_not_block' };
  }
  // 回环先于白名单：目标是本机时不构成外联，拦它只会打断宿主自己的本地 IPC，
  // 换不到任何安全收益。allowLoopback=false 可关掉这条（例如专门测「连本机也不许」）。
  // 注意这里只放行真回环，IP 字面量照常走白名单 —— 否则样本把域名换成 IP 就绕过去了。
  if (o.allowLoopback !== false && isLoopbackTarget(host)) {
    return { action: 'allow', mode, host, reason: 'loopback_allowed' };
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
 * 目标是否是回环地址。
 *
 * block 模式的目的不是「禁止一切连接」，而是「样本不得触达机器之外」。回环流量根本不出机器，
 * 拦它换不到任何安全收益，却会连宿主自己的本地 IPC 一起打断 —— 那种「安全」是把工具弄坏。
 *
 * 只认真回环，不认「所有 IP 字面量」。这里曾经把任何 IPv4 字面量都算作放行，理由是「没有名字
 * 可解析，也就没有 DNS 外联」—— 那把「有没有 DNS 查询」当成了「有没有外联」，结论是错的：
 * net.connect('192.0.2.1') 不查 DNS，但它恰恰是最纯粹的外联。放宽这一条等于给 block 开了一个
 * 后门：只要样本把域名换成它解析出的 IP，就能绕过全部白名单。
 *
 * @param {string|undefined|null} host
 * @returns {boolean}
 */
export function isLoopbackTarget(host) {
  const h = String(host || '').trim().toLowerCase();
  if (!h) return false;
  const bare = h.startsWith('[') ? h.slice(1, h.indexOf(']') >= 0 ? h.indexOf(']') : undefined) : h;
  // 去掉端口（裸 IPv6 有多个冒号，不能按冒号切）
  const noPort = bare.indexOf(':') === bare.lastIndexOf(':') ? bare.split(':')[0] : bare;
  if (noPort === 'localhost' || noPort.endsWith('.localhost')) return true;
  if (noPort === '::1' || noPort === '0:0:0:0:0:0:0:1' || noPort === '::') return true;
  if (noPort === '0.0.0.0') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(noPort);
  // 整个 127/8 都是回环，不只是 127.0.0.1。其它 IPv4 是外联，必须交给白名单判定。
  return Boolean(v4) && Number(v4[1]) === 127;
}

/**
 * 造一个可抛出的拦截错误。
 * code 固定为 JRL_NET_BLOCKED，调用方据此走自己的错误分支；
 * cause 里带上人话原因，at 是拦截时刻（毫秒），与审计事件同一个时间点。
 * @param {{host?: string, url?: string, method?: string}} rec
 * @param {number} at
 * @param {string} [reason]
 * @param {string} [protocol] 触发拦截的协议层（net / http / dns / ...），用于错误消息
 * @returns {Error}
 */
export function buildBlockError(rec, at, reason, protocol) {
  const r = rec || {};
  const host = r.host || '(unknown)';
  const proto = protocol || r.kind || 'net';
  const err = new TypeError('blocked by net policy: ' + proto + ' ' + host);
  err.code = BLOCK_CODE;
  err.host = host;
  err.at = at;
  err.protocol = proto;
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
    // target 必须与 network_request 那条一致：只有请求侧带 target、拦截侧不带，
    // 「这条被拒的是谁」就要回去配对前一条事件才知道，等于审计断了半截。
    target: e.target || r.target || r.host || '',
    // protocol 指明是哪一层拒的（fetch / xhr / net / http / https / tls / http2 / dgram / dns），
    // 同一份审计里必须能分辨，否则事后无法判断拦截点是否真的生效。
    protocol: e.protocol || r.kind || '',
    transport: 'denied',
    blocked: true,
    status_code: 0,
    duration_ms: Number(e.durationMs) || 0,
  };
}
