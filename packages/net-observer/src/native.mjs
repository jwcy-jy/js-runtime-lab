// 原生网络层观测与拦截（P4 / v1.3.0）
//
// 职责：把 fetch / XMLHttpRequest 之外的真实出口接进同一套策略与审计。
// 覆盖 node:net、node:http、node:https、node:dgram、node:dns、node:dns/promises。
//
// 三条自我约束，写在最前面因为后面每个 hook 都靠它们成立：
//
// 1. 不伪造任何对象。环境里没有某个方法就跳过，绝不让样本拿到一个假 socket、假 ClientRequest。
//    被拒时按该层自己的失败方式失败：同步 API 抛错，回调 API 走回调错误，Promise API reject。
// 2. 不重复审计。http/https 是最外层，先判定再调用原函数；socket.connect 与 dns.lookup 在它的
//    同步调用窗口内被触发时用 quiet 计数压掉，否则一次请求会在审计里出现三次。
// 3. 只包出口。net.Server.listen、http.createServer 是入站，不在这里处理 —— 拦入站不是
//    「样本不外联」这件事的一部分，混进来只会让边界说不清。
//
// 修改方式是给内置模块的导出对象重写同名方法。不需要 loader，也不需要改样本，但有一个前提：
// 样本的 import 必须发生在 hook 装好之后。
//
// 已实测：`import http from 'node:http'` 与 `import { request } from 'node:http'` 都指向被包过的
// 版本 —— 只要这次 import 是在 patch 之后解析的。ESM 对内置模块的命名导出是在首次为它建立
// 命名空间时快照的，不是活绑定：在 patch 之前就已经 import 过的模块，命名导入仍指向原函数。
// 沙箱里 child.mjs 先装 hook 再动态 import 样本，正好落在这个前提上；
// 若将来改成静态 import 样本，这条保证就失效 —— 那时样本会绕过全部原生层观测。

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const NATIVE_PROTOCOLS = ['net', 'http', 'https', 'dgram', 'dns', 'dns.promises'];

// 这些方法第一个参数是被解析的主机名，拒绝即等于拒绝解析。
const DNS_CALLBACK_METHODS = [
  'lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname',
  'resolveMx', 'resolveNs', 'resolveTxt', 'resolveSrv', 'resolveCaa',
  'resolvePtr', 'resolveNaptr', 'resolveSoa', 'reverse',
];

const DNS_PROMISE_METHODS = DNS_CALLBACK_METHODS.concat(['lookupService']);

function tryRequire(id) {
  try { return require(id); } catch (_) { return null; }
}

function splitHostPort(value) {
  const s = String(value == null ? '' : value);
  if (!s) return { host: '', port: '' };
  // [::1]:8080
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end > 0) {
      const rest = s.slice(end + 1);
      return { host: s.slice(1, end), port: rest.startsWith(':') ? rest.slice(1) : '' };
    }
  }
  const colon = s.lastIndexOf(':');
  // 裸 IPv6 有几个冒号，不能当 host:port 切
  if (colon > 0 && s.indexOf(':') === colon) {
    return { host: s.slice(0, colon), port: s.slice(colon + 1) };
  }
  return { host: s, port: '' };
}

function hostOf(options) {
  if (!options || typeof options !== 'object') return '';
  const raw = options.hostname || options.host || '';
  return splitHostPort(raw).host;
}

function portOf(options) {
  if (!options || typeof options !== 'object') return '';
  const fromHost = splitHostPort(options.host || '').port;
  return String(options.port || fromHost || '');
}

/**
 * 把 http.request / http.get / https.* 的参数形态归一到一份上下文。
 * 三种写法都要认：request(url[, options][, cb])、request(options[, cb])、request(new URL(...))。
 */
function httpContext(defaultProtocol, args) {
  const a0 = args[0];
  let url = '';
  let options = {};
  if (typeof a0 === 'string' || (typeof URL !== 'undefined' && a0 instanceof URL)) {
    url = String(a0);
    if (args[1] && typeof args[1] === 'object') options = args[1];
  } else if (a0 && typeof a0 === 'object') {
    options = a0;
  }

  let protocol = defaultProtocol;
  let host = '';
  let port = '';
  let pathname = '/';
  if (url) {
    try {
      const u = new URL(url);
      host = u.hostname;
      port = u.port;
      pathname = u.pathname + (u.search || '');
      if (u.protocol) protocol = u.protocol.replace(':', '');
    } catch (_) {}
  }
  if (options && typeof options === 'object') {
    if (!host) host = hostOf(options);
    if (!port) port = portOf(options);
    if (options.path) pathname = String(options.path);
    if (options.protocol) protocol = String(options.protocol).replace(':', '');
  }
  const method = String((options && options.method) || 'GET').toUpperCase();
  const target = host ? host + (port ? ':' + port : '') : pathname;
  return {
    protocol,
    host,
    port,
    method,
    path: pathname,
    target,
    url: host ? protocol + '://' + target + pathname : pathname,
  };
}

function socketContext(args) {
  const a0 = args[0];
  if (typeof a0 === 'number' || (typeof a0 === 'string' && /^\d+$/.test(a0))) {
    return { host: String(args[1] == null ? '' : args[1]), port: String(a0) };
  }
  if (typeof a0 === 'string') {
    // unix socket 路径或 IPC 名：没有主机名，但仍然是本机内部通道
    return { host: 'localhost', port: '', path: a0 };
  }
  if (a0 && typeof a0 === 'object') {
    return { host: hostOf(a0), port: portOf(a0), path: a0.path || '' };
  }
  return { host: '', port: '' };
}

// dgram 的 send 有四个重载，按参数形状分辨，不猜：
//   send(msg, port[, address][, cb])
//   send(msg[, cb])                       —— 仅 connect() 之后可用
//   send(buffer, offset, length, port[, address][, cb])   —— 已废弃，但仍有人用
// 曾经这里把「第二个参数是数字」一律当 port，于是废弃重载的 offset 被当成端口，
// 审计里会出现一条发往 0.0.0.0:0 的假记录。宁可少记一条，也不能记错一条。
function dgramContext(self, args) {
  const n1 = args[1], n2 = args[2], n3 = args[3];
  if (typeof n1 === 'number' && typeof n2 === 'number' && typeof n3 === 'number') {
    const addr = typeof args[4] === 'string' ? args[4] : '';
    return { host: addr, port: String(n3) };
  }
  if (typeof n1 === 'number') {
    return { host: typeof n2 === 'string' ? n2 : '', port: String(n1) };
  }
  // 已 connect 的 socket：地址在 socket 自己身上，不在参数里。
  const remote = self && self.remoteAddress ? String(self.remoteAddress) : '';
  const remotePort = self && self.remotePort != null ? String(self.remotePort) : '';
  return { host: remote, port: remotePort };
}

/**
 * 安装原生层 hook。
 *
 * @param {{mode?: string, guard?: Function, log?: Function, protocols?: string[]}} opts
 *   guard(info) 必须在拒绝时返回一个 Error（含 code JRL_NET_BLOCKED），放行时返回 null。
 *   判定与审计都在调用方，这一层只负责「在正确的时机把上下文交给它」。
 * @returns {{installed: boolean, hooked: object, stats: object, uninstall: Function}}
 */
export function installNativeHooks(opts) {
  const o = opts || {};
  const guard = typeof o.guard === 'function' ? o.guard : function () { return null; };
  const log = typeof o.log === 'function' ? o.log : function () {};
  const wanted = Array.isArray(o.protocols) ? o.protocols : NATIVE_PROTOCOLS;
  const disabled = new Set(NATIVE_PROTOCOLS.filter((p) => wanted.indexOf(p) < 0));

  const hooked = { net: false, http: false, https: false, dgram: false, dns: false, 'dns.promises': false };
  const restores = [];
  // 同步调用窗口计数：http/https 已经在最外层判定过，它内部再触发的 socket.connect /
  // dns.lookup 不再判定，否则一次请求会在审计里出现三行，而且判定理由互相矛盾。
  let quiet = 0;

  function blocked(info, err) {
    try {
      log('[net] BLOCKED ' + info.protocol + ' ' + (info.target || info.host || '?') +
        (info.method ? ' ' + info.method : '') + '  (' + ((err.cause && err.cause.message) || 'denied') + ')');
    } catch (_) {}
  }

  // 通用包装：同步 API，被拒即抛错（该层自己的失败方式就是 throw）。
  function wrapSync(obj, name, protocol, buildInfo) {
    if (!obj || typeof obj[name] !== 'function') return false;
    const orig = obj[name];
    const wrapper = function (...args) {
      if (quiet > 0) return orig.apply(this, args);
      let info;
      try { info = buildInfo(args, this); } catch (_) { info = { protocol, host: '', target: '' }; }
      info.protocol = protocol;
      const err = guard(info);
      if (err) { blocked(info, err); throw err; }
      quiet++;
      try { return orig.apply(this, args); } finally { quiet--; }
    };
    obj[name] = wrapper;
    restores.push(function () { try { obj[name] = orig; } catch (_) {} });
    return true;
  }

  // ---------------- node:net ----------------
  const net = disabled.has('net') ? null : tryRequire('node:net');
  if (net) {
    const socketWrap = wrapSync(net.Socket && net.Socket.prototype, 'connect', 'net', (args) => {
      const c = socketContext(args);
      return { host: c.host, port: c.port, method: '', target: c.host + (c.port ? ':' + c.port : ''), url: c.path || ('tcp://' + c.host + ':' + c.port) };
    });
    // net.connect 与 net.createConnection 是同一个函数对象，必须两个名字都换掉，
    // 否则换掉一个、另一个仍指向原函数，样本换个写法就绕过观测。
    const connWrap = wrapSync(net, 'connect', 'net', (args) => {
      const c = socketContext(args);
      return { host: c.host, port: c.port, method: '', target: c.host + (c.port ? ':' + c.port : ''), url: c.path || ('tcp://' + c.host + ':' + c.port) };
    });
    if (connWrap && net.createConnection !== net.connect) {
      const origCreate = net.createConnection;
      net.createConnection = net.connect;
      restores.push(function () { try { net.createConnection = origCreate; } catch (_) {} });
    }
    hooked.net = socketWrap || connWrap;
  }

  // ---------------- node:http / node:https ----------------
  for (const proto of ['http', 'https']) {
    if (disabled.has(proto)) continue;
    const m = tryRequire('node:' + proto);
    if (!m) continue;
    const a = wrapSync(m, 'request', proto, (args) => httpContext(proto, args));
    const b = wrapSync(m, 'get', proto, (args) => httpContext(proto, args));
    hooked[proto] = a || b;
  }

  // ---------------- node:dgram ----------------
  const dgram = disabled.has('dgram') ? null : tryRequire('node:dgram');
  if (dgram && dgram.Socket && dgram.Socket.prototype) {
    const sendWrap = wrapSync(dgram.Socket.prototype, 'send', 'dgram', (args, self) => {
      const c = dgramContext(self, args);
      return { host: c.host, port: c.port, method: 'SEND', target: c.host + (c.port ? ':' + c.port : ''), url: 'udp://' + c.host + ':' + c.port };
    });
    const connWrap = wrapSync(dgram.Socket.prototype, 'connect', 'dgram', (args) => {
      const c = socketContext(args);
      return { host: c.host, port: c.port, method: 'CONNECT', target: c.host + (c.port ? ':' + c.port : ''), url: 'udp://' + c.host + ':' + c.port };
    });
    hooked.dgram = sendWrap || connWrap;
  }

  // ---------------- node:dns ----------------
  // 回调式：拒绝时把错误交给回调，而不是同步抛 —— 这个签名承诺的是「结果通过回调送达」，
  // 同步抛会让只用回调写法的样本在 try 之外崩溃，那也不是它本来会遇到的失败方式。
  const dns = disabled.has('dns') ? null : tryRequire('node:dns');
  if (dns) {
    let any = false;
    for (const name of DNS_CALLBACK_METHODS) {
      if (typeof dns[name] !== 'function') continue;
      const orig = dns[name];
      dns[name] = function (...args) {
        if (quiet > 0) return orig.apply(this, args);
        const host = String(args[0] == null ? '' : args[0]);
        const info = { protocol: 'dns', host, port: '', method: name.toUpperCase(), target: host, url: 'dns://' + host };
        const err = guard(info);
        if (err) {
          blocked(info, err);
          const cb = args[args.length - 1];
          if (typeof cb === 'function') { process.nextTick(() => cb(err)); return undefined; }
          throw err;
        }
        quiet++;
        try { return orig.apply(this, args); } finally { quiet--; }
      };
      restores.push(function () { try { dns[name] = orig; } catch (_) {} });
      any = true;
    }
    hooked.dns = any;
  }

  // dns/promises 是另一个模块对象，导出与 dns.promises 是同一个，必须单独包。
  const dnsProm = disabled.has('dns.promises') ? null : tryRequire('node:dns/promises');
  if (dnsProm) {
    let any = false;
    for (const name of DNS_PROMISE_METHODS) {
      if (typeof dnsProm[name] !== 'function') continue;
      const orig = dnsProm[name];
      dnsProm[name] = function (...args) {
        if (quiet > 0) return orig.apply(this, args);
        const host = String(args[0] == null ? '' : args[0]);
        const info = { protocol: 'dns.promises', host, port: '', method: name.toUpperCase(), target: host, url: 'dns://' + host };
        const err = guard(info);
        if (err) { blocked(info, err); return Promise.reject(err); }
        quiet++;
        try { return orig.apply(this, args); } finally { quiet--; }
      };
      restores.push(function () { try { dnsProm[name] = orig; } catch (_) {} });
      any = true;
    }
    hooked['dns.promises'] = any;
  }

  return {
    installed: restores.length > 0,
    hooked,
    uninstall() {
      for (let i = restores.length - 1; i >= 0; i--) { try { restores[i](); } catch (_) {} }
      restores.length = 0;
      for (const k of Object.keys(hooked)) hooked[k] = false;
    },
  };
}