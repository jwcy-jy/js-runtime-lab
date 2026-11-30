// 原生网络层观测与拦截（P4 / v1.3.0 起，v1.4.0 补齐 tls、http2 与 dns.Resolver）
//
// 职责：把 fetch / XMLHttpRequest 之外的真实出口接进同一套策略与审计。
// 覆盖 node:net、node:http、node:https、node:tls、node:http2、node:dgram、node:dns、
// node:dns/promises，以及 dns.Resolver / dnsPromises.Resolver 两个类的原型方法。
//
// 四条自我约束，写在最前面因为后面每个 hook 都靠它们成立：
//
// 1. 不伪造任何对象。环境里没有某个方法就跳过，绝不让样本拿到一个假 socket、假 ClientRequest。
//    被拒时按该层自己的失败方式失败：同步 API 抛错，回调 API 走回调错误，Promise API reject。
// 2. 不重复审计。http/https/tls 是最外层，先判定再调用原函数；socket.connect、tls.connect 与
//    dns.lookup 在它的同步调用窗口内被触发时用 quiet 计数压掉，否则一次请求会在审计里出现三次。
// 3. 只包出口。net.Server.listen、http.createServer 是入站，不在这里处理 —— 拦入站不是
//    「样本不外联」这件事的一部分，混进来只会让边界说不清。
// 4. tls 与 http2 是被显式包装的，但拦住它们的从来不是这两个包装：二者最终都会调用
//    net.Socket.prototype.connect，net 这一层已经拒绝。显式包装只为把审计标签写对 ——
//    一次 TLS 握手记成 'net' 会让事后判断「拦截点到底在哪一层」变成猜谜。
//
// 修改方式是给内置模块的导出对象重写同名方法。不需要 loader，也不需要改样本。
//
// 关于 ESM 命名导入：内置模块的命名导出在首次建立命名空间时快照，不是活绑定；但
// syncBuiltinESMExports() 会把模块命名空间重新指向当前的导出对象，所以 patch 之前就已经
// import 过的命名导入（`import { request } from 'node:http'`）在 sync 之后同样拿到包装版。
// 每个 install 与 uninstall 各 sync 一次，就是为了让这件事对使用方不可见。
// 唯一修不掉的是样本自己做的值捕获（`const { connect } = net`）：那是普通 JS 变量，
// 与模块系统无关，只能在它之前装 hook —— 沙箱里 child.mjs 先装 hook 再动态 import 样本，
// 正好落在这个前提上。若将来改成静态 import 样本，值捕获就能绕过全部原生层观测。

import { createRequire, syncBuiltinESMExports } from 'node:module';

const require = createRequire(import.meta.url);

export const NATIVE_PROTOCOLS = [
  'net', 'http', 'https', 'tls', 'http2', 'dgram', 'dns', 'dns.promises', 'dns.resolver',
];

// 这些方法第一个参数是被解析的主机名，拒绝即等于拒绝解析。
const DNS_CALLBACK_METHODS = [
  'lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname',
  'resolveMx', 'resolveNs', 'resolveTxt', 'resolveSrv', 'resolveCaa',
  'resolvePtr', 'resolveNaptr', 'resolveSoa', 'reverse',
];

const DNS_PROMISE_METHODS = DNS_CALLBACK_METHODS.concat(['lookupService']);

// dns.Resolver 类上能外联的方法：模块级那套去掉 lookup —— Resolver 没有 lookup，它只做
// 纯 DNS 查询（lookup 走的是 getaddrinfo，属于系统解析器，只有模块级入口）。
const RESOLVER_METHODS = DNS_CALLBACK_METHODS.filter((m) => m !== 'lookup');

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

// tls.connect 的三种写法，与 net 同形但不完全同：
//   connect(options[, cb])             —— 最常见，host / port / socket / path 都在 options 里
//   connect(port[, host][, options][, cb])
//   connect(path[, options][, cb])      —— unix socket
// 另有 tls.connect({ socket }) 这种把已有 socket 升级成 TLS 的用法：那种调用参数里根本没有
// 主机名，地址只存在于 socket 对象上。拿不到就留空 —— 空主机会走白名单判定并被拒，
// 不会因为「看不出目标」而被放行。
function tlsContext(args) {
  const a0 = args[0];
  const c = socketContext(args);
  let host = c.host;
  let port = c.port;
  let path = c.path || '';
  const opts = args.find((x) => x && typeof x === 'object' && !(x instanceof URL));
  if (opts) {
    // servername 是 SNI 里的主机名，host/hostname 缺省时才用它：三者指向同一台机器，
    // 但 servername 可以只写域名不带端口，是最后一道可用的线索。
    if (!host) host = String(opts.host || opts.hostname || opts.servername || '');
    if (!port && opts.port != null) port = String(opts.port);
    if (!path && opts.path) path = String(opts.path);
    const sock = opts.socket;
    if (!host && sock) {
      const remote = sock.remoteAddress ? String(sock.remoteAddress) : (sock._host || '');
      if (remote) host = splitHostPort(remote).host;
      if (!port && sock.remotePort != null) port = String(sock.remotePort);
    }
  }
  return { host: splitHostPort(host).host, port, path };
}

// http2.connect(authority[, options][, listener])：authority 是 URL 字符串或 URL 对象，
// 也可能是 'host:port' 这种没有 scheme 的形状。两种都要认，否则一次 HTTP/2 连接会在
// 审计里留下一条空目标的记录 —— 那比没有记录更难追。
function http2Context(args) {
  const a0 = args[0];
  const opts = args[1] && typeof args[1] === 'object' ? args[1] : {};
  let host = '';
  let port = '';
  const raw = String(a0 == null ? '' : a0);
  try {
    const u = new URL(raw);
    host = u.hostname;
    port = u.port;
  } catch (_) {
    const sp = splitHostPort(raw);
    host = sp.host;
    port = sp.port;
  }
  if (!host && opts.host) host = splitHostPort(String(opts.host)).host;
  if (!port && opts.port != null) port = String(opts.port);
  return { host, port };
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

  // 形状与 NATIVE_PROTOCOLS 保持一致：报告方按这里的键名逐项读，缺一个键就等于那一层
  // 「没被观测也没被报告」，比 false 更糟。
  const hooked = {};
  for (const p of NATIVE_PROTOCOLS) hooked[p] = false;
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

  // ---------------- node:tls ----------------
  // 拦住 tls.connect 的从来不是这个包装，是 net.Socket.prototype.connect：TLS 握手最后一步
  // 走的是 socket。显式包装的唯一目的是让审计把「这是一次 TLS 连接」写出来，而不是含糊地
  // 记成 net。tagOnly 语义就这样：只补标签，不改变决策（决策仍由同一个 guard 做）。
  const tls = disabled.has('tls') ? null : tryRequire('node:tls');
  if (tls) {
    const connectWrap = wrapSync(tls, 'connect', 'tls', (args) => {
      const c = tlsContext(args);
      return {
        host: c.host,
        port: c.port,
        method: '',
        target: c.host + (c.port ? ':' + c.port : ''),
        url: c.path ? 'tls+unix://' + c.path : 'tls://' + c.host + ':' + c.port,
      };
    });
    hooked.tls = connectWrap;
  }

  // ---------------- node:http2 ----------------
  // 同上：http2.connect 也被 net 层拦住，这里只为标签。createServer 是入站，不挂。
  const http2 = disabled.has('http2') ? null : tryRequire('node:http2');
  if (http2) {
    const connectWrap = wrapSync(http2, 'connect', 'http2', (args) => {
      const c = http2Context(args);
      return {
        host: c.host,
        port: c.port,
        method: '',
        target: c.host + (c.port ? ':' + c.port : ''),
        url: 'h2://' + c.host + ':' + c.port,
      };
    });
    hooked.http2 = connectWrap;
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

  // ---------------- dns.Resolver / dnsPromises.Resolver ----------------
  // 这是 v1.4.0 补上的真逃逸口，不是标签问题：模块级 dns.resolve4 与
  // new dns.Resolver().resolve4 走的是两条路 —— 前者是模块函数，后者查原型。实测把原型
  // 打上 patch 之后，模块级调用一次都不会经过原型（PROTO_FIRED 为空），反过来也一样。
  // 所以两处必须各挂一遍，谁也不能替代谁。
  //
  // 两个 Resolver 的原型是不同对象（dns.Resolver.prototype !== dnsPromises.Resolver.prototype），
  // 各自的方法也不是同一个函数，所以这里对每个模块各挂一次，不共享 restores。
  //
  // 方法可能挂在 Resolver.prototype 上，也可能挂在它的父原型上（getServers / setServers 就在
  // 父原型上）。沿原型链找真正持有者再改，否则给子原型新建一个自有属性，会让
  // 「有没有 patch 过」变得不可判断，也无法正确还原。
  function ownerOf(obj, name) {
    let cur = obj;
    while (cur) {
      if (Object.getOwnPropertyDescriptor(cur, name)) return cur;
      cur = Object.getPrototypeOf(cur);
    }
    return null;
  }

  function findOwner(obj, name) {
    const owner = ownerOf(obj, name);
    return owner ? Object.getOwnPropertyDescriptor(owner, name) : null;
  }

  function wrapResolver(moduleObj, protocol, style) {
    if (!moduleObj || typeof moduleObj.Resolver !== 'function') return false;
    const proto = moduleObj.Resolver.prototype;
    if (!proto) return false;
    let any = false;
    for (const name of RESOLVER_METHODS) {
      const desc = findOwner(proto, name);
      if (!desc || typeof desc.value !== 'function' || !desc.writable) continue;
      const owner = ownerOf(proto, name);
      if (!owner) continue;
      const orig = owner[name];
      owner[name] = function (...args) {
        if (quiet > 0) return orig.apply(this, args);
        const host = String(args[0] == null ? '' : args[0]);
        const info = {
          protocol, host, port: '', method: name.toUpperCase(),
          target: host, url: 'dns://' + host,
        };
        const err = guard(info);
        if (err) {
          blocked(info, err);
          // 失败方式必须与这一层一致：回调式交给回调且必须异步（同步抛会打乱调用方的
          // 错误处理顺序，也违反 Node 自己的异步约定），Promise 式一律 reject。
          if (style === 'promise') return Promise.reject(err);
          const cb = args[args.length - 1];
          if (typeof cb === 'function') { process.nextTick(() => cb(err)); return undefined; }
          throw err;
        }
        quiet++;
        try { return orig.apply(this, args); } finally { quiet--; }
      };
      restores.push(function () { try { owner[name] = orig; } catch (_) {} });
      any = true;
    }
    return any;
  }

  // 注意这里不能用上面的 dns / dnsProm 变量：那两个在 'dns' / 'dns.promises' 被关掉时是
  // null，而 dns.resolver 是一个独立的开关 —— 关掉模块级函数、只留 Resolver 是合法配置。
  if (!disabled.has('dns.resolver')) {
    const dnsForResolver = tryRequire('node:dns');
    const dnsPromForResolver = tryRequire('node:dns/promises');
    const a = wrapResolver(dnsForResolver, 'dns.resolver', 'callback');
    const b = wrapResolver(dnsPromForResolver, 'dns.resolver', 'promise');
    hooked['dns.resolver'] = a || b;
  }

  // 装完之后把内置模块的 ESM 命名空间重新指一遍：命名导出在首次 import 时就快照了，
  // 不 sync 的话，「patch 之前已经 import 过 node:net 的代码」拿到的仍是原函数。
  // sync 不改任何决策，只是让已存在的绑定跟上 —— 唯一修不掉的仍是使用方自己做的值捕获。
  if (restores.length > 0) { try { syncBuiltinESMExports(); } catch (_) {} }

  return {
    installed: restores.length > 0,
    hooked,
    uninstall() {
      for (let i = restores.length - 1; i >= 0; i--) { try { restores[i](); } catch (_) {} }
      restores.length = 0;
      for (const k of Object.keys(hooked)) hooked[k] = false;
      // 还原之后同样要 sync：否则命名空间还指回包装版，卸载等于没卸干净。
      try { syncBuiltinESMExports(); } catch (_) {}
    },
  };
}