// js-runtime-lab 网络观测层（P2 / stage 1）
//
// 目标：把样本发出的 fetch / XMLHttpRequest 全部记录下来，同时尽量不改变样本的执行结果。
//
// 模式（config.net.mode）：
//   off      不安装 hook，行为与 P1 一致。
//   observe  记录每一次出站请求。默认不真的发包：直接返回一个受控的合成响应，
//            样本因此不会因为断网而抛错，能继续往下跑，你能看到它的完整请求序列。
//            若显式设置 net.passthrough=true，则记录后交给真正的 fetch 发出去。
//   block     记录 + 按 allowHosts 决策（数组为空表示全拒）。未放行的请求以网络错误返回，
//            样本会走它自己的错误分支 —— 这是第二步要观察的东西。
//
// 诚实边界（v1.3.0 起）：覆盖 globalThis.fetch / XMLHttpRequest，以及 node:net / node:http /
// node:https / node:dgram / node:dns / node:dns/promises 六个模块出口。这是应用与模块层的出口
// 覆盖，不是物理或内核级隔离：样本用原生插件、子进程（child_process 留待 v2.0.0）、或已经拿到的
// 原生句柄仍可绕开。所以它是观测与策略点，不是安全边界。
//
// 出口清单（这个模块对外只有两个名字）：
//   NET_MODES            ['off','observe','block'] —— 模式是封闭词表，别处不再拼字符串
//   installNetObserver   装 hook，返回卸载函数；副作用只发生在这一次调用里
// 判定与错误形状在 ./policy.mjs（decide / normalizeHosts / buildBlockError / auditBlocked），
// 模块级出口在 ./native.mjs（installNativeHooks / NATIVE_PROTOCOLS）。三个文件的分工是
// 「装什么」「怎么判」「判给谁」——新增出口时先确认它属于哪一格，不要在图省事的地方加一层。

import { Buffer } from 'node:buffer';
import { performance as nativePerformance } from 'node:perf_hooks';
import { decide, normalizeHosts, buildBlockError, auditBlocked } from './policy.mjs';
import { installNativeHooks, NATIVE_PROTOCOLS } from './native.mjs';

export const NET_MODES = ['off', 'observe', 'block'];

const DEFAULT_CONFIG = {
  mode: 'observe',
  passthrough: false,
  allowHosts: [],
  maxRequests: 200,
  maxBodyBytes: 2048,
  syntheticStatus: 200,
  syntheticBody: '{"ok":true,"source":"js-runtime-lab-net-observer"}',
  sensitiveKeys: [],
  headerValueLimit: 120,
  headerCountLimit: 6,
  // block 模式下回环默认放行：它不构成「触达机器之外」。
  // 设成 false 才是「连本机也不许」，只有专门测这条时才有意义。
  allowLoopback: true,
  // 原生模块出口：true 全挂，false 不挂，数组则按协议白名单挂（'net' / 'http' / 'dns' ...）。
  native: true,
};

function headerObject(h) {
  const out = {};
  if (!h) return out;
  if (typeof h.forEach === 'function' && typeof h.get === 'function') {
    try { h.forEach((v, k) => { out[String(k)] = String(v); }); return out; } catch (_) {}
  }
  if (Array.isArray(h)) {
    for (const pair of h) {
      if (pair && pair.length === 2) out[String(pair[0])] = String(pair[1]);
    }
    return out;
  }
  if (typeof h === 'object') {
    for (const k of Object.keys(h)) out[String(k)] = String(h[k]);
  }
  return out;
}

function bodyInfo(body) {
  if (body === undefined || body === null) return { bytes: 0, text: '' };
  try {
    if (typeof body === 'string') return { bytes: Buffer.byteLength(body), text: body };
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
      const s = body.toString();
      return { bytes: Buffer.byteLength(s), text: s };
    }
    if (body instanceof ArrayBuffer) return { bytes: body.byteLength, text: '[binary ArrayBuffer]' };
    if (ArrayBuffer.isView(body)) return { bytes: body.byteLength, text: '[binary ' + body.constructor.name + ']' };
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      let n = 0;
      try { for (const _k of body.keys()) n++; } catch (_) {}
      return { bytes: 0, text: '[FormData fields=' + n + ']' };
    }
    if (typeof Blob !== 'undefined' && body instanceof Blob) {
      return { bytes: body.size, text: '[Blob ' + (body.type || 'unknown') + ']' };
    }
    const s = String(body);
    return { bytes: Buffer.byteLength(s), text: s };
  } catch (e) {
    return { bytes: 0, text: '[unreadable body: ' + ((e && e.message) || 'unknown') + ']' };
  }
}

function safeUrl(raw) {
  const s = String(raw);
  try {
    const u = new URL(s, 'http://localhost/');
    return { url: u.href, host: u.host, protocol: u.protocol, path: u.pathname + u.search };
  } catch (_) {
    return { url: s, host: '', protocol: '', path: s };
  }
}

// 在不破坏原 Proxy 观测的前提下，给 window / self 叠一层额外属性。
// 否则 window.fetch 会先撞上 env-core 的白名单判定，直接返回 undefined。
function layerWith(obj, extra) {
  return new Proxy(obj, {
    get(t, p, r) { if (p in extra) return extra[p]; return Reflect.get(t, p, r); },
    set(t, p, v, r) { if (p in extra) { extra[p] = v; return true; } return Reflect.set(t, p, v, r); },
    has(t, p) { return p in extra || Reflect.has(t, p); },
  });
}

export function installNetObserver(opts) {
  const o = opts || {};
  const cfg = Object.assign({}, DEFAULT_CONFIG, o.config || {});
  const emit = typeof o.emit === 'function' ? o.emit : function () {};
  const log = typeof o.log === 'function' ? o.log : function () {};

  const mode = String(cfg.mode || 'observe').toLowerCase();
  if (mode === 'off') {
    return { installed: false, mode: 'off', uninstall() {}, stats: emptyStats('off') };
  }

  const allowHosts = normalizeHosts(cfg.allowHosts);
  const sensitive = (cfg.sensitiveKeys || []).map((s) => String(s).toLowerCase());
  const maxRequests = Math.max(1, Number(cfg.maxRequests) || 200);
  const maxBodyBytes = Math.max(16, Number(cfg.maxBodyBytes) || 2048);

  // 真发包时必须把原生 performance 还给 undici。
  // 环境垫片把 globalThis.performance 换成了白名单 Proxy，而 undici 在响应结束时
  // 会调用 performance.markResourceTiming() —— 假对象没有这个方法，真 fetch 直接崩：
  //   TypeError: markResourceTiming is not a function
  // 所以 passthrough 模式下让原生 performance 覆盖垫片，代价是这一轮不再记录
  // performance.* 的读取事件。合成响应不碰 undici，因此不受影响。
  const originalPerformance = globalThis.performance;
  const restoreNativePerformance = cfg.passthrough === true;
  if (restoreNativePerformance) {
    try {
      Object.defineProperty(globalThis, 'performance', {
        value: nativePerformance, configurable: true, writable: true, enumerable: true,
      });
    } catch (_) {}
  }

  // 环境探测必须在 stats 之前：xhrHooked 就是从这里取的，放后面会踩 TDZ。
  const hadFetch = typeof globalThis.fetch === 'function';
  const hadXHR = typeof globalThis.XMLHttpRequest === 'function';
  const originalFetch = hadFetch ? globalThis.fetch : null;
  const originalXHR = hadXHR ? globalThis.XMLHttpRequest : null;

  const stats = {
    mode,
    passthrough: cfg.passthrough === true,
    requests: 0,
    blocked: 0,
    synthesized: 0,
    passedThrough: 0,
    errors: 0,
    truncated: false,
    nativePerformance: restoreNativePerformance,
    // 明确的「有没有挂 XHR」信号：false 表示环境里本来就没有 XMLHttpRequest，
    // 我们没有伪造它，因此这一轮的 XHR 出站是观测盲区。报告要能说清这一点。
    xhrHooked: hadXHR,
    // 原生层单独计数：把「样本用了 node:net」与「样本用了 fetch」混在一个数字里，
    // 事后就没法判断哪一层真的被覆盖到了。
    nativeRequests: 0,
    nativeBlocked: 0,
    nativeHooked: {},
    hosts: [],
  };
  const hostSet = new Set();

  // 判定规则只在 policy.mjs 里，这里不复制第二份。
  function decideFor(host) {
    return decide({ mode, host, allowHosts, allowLoopback: cfg.allowLoopback !== false });
  }

  // ---------------- 原生层 guard ----------------
  // 由 native.mjs 在每次出站时同步调用。返回 Error 表示拦截，返回 null 表示放行。
  // 这里做三件事，顺序不能变：先判定、再审计、最后把错误交回去 —— 审计必须写完才允许失败，
  // 否则「审计失败 == 放行」会在第二层再犯一次（fetch 那条路径踩过，见 record 的注释）。
  function guardNative(info) {
    const proto = String((info && info.protocol) || 'native');
    const host = String((info && info.host) || '');
    const method = String((info && info.method) || '');
    const target = String((info && info.target) || host || '');
    const at = Date.now();
    const decision = decideFor(host);
    const allowed = decision.action === 'allow';

    stats.nativeRequests++;
    bumpHost(host);

    const rec = {
      kind: proto,
      method,
      url: String((info && info.url) || target),
      host,
      header_names: [],
      headers: {},
      body_bytes: 0,
    };

    if (shouldRecord()) {
      record(rec, 'network_request', {
        transport: allowed ? 'native' : 'denied',
        allowed,
        protocol: proto,
        target,
        port: String((info && info.port) || ''),
      });
    }

    if (allowed) return null;

    stats.nativeBlocked++;
    stats.blocked++;
    const err = buildBlockError(rec, at, decision.reason, proto);
    try {
      if (shouldRecord()) {
        record(rec, 'network_response', auditBlocked(rec, at, {
          mode, reason: decision.reason, durationMs: 0, protocol: proto, target,
        }));
      }
    } catch (auditErr) {
      try { log('[net] audit failed for blocked native egress: ' + ((auditErr && auditErr.message) || auditErr)); } catch (_) {}
    }
    return err;
  }

  function isSensitiveName(name) {
    const n = String(name).toLowerCase();
    for (const k of sensitive) { if (n.indexOf(k) >= 0) return true; }
    return false;
  }

  function isSensitiveText(text) {
    const t = String(text).toLowerCase();
    for (const k of sensitive) { if (t.indexOf(k) >= 0) return true; }
    return false;
  }

  function cleanHeaders(raw) {
    const obj = headerObject(raw);
    const names = Object.keys(obj);
    const out = {};
    let kept = 0;
    for (const name of names) {
      if (kept >= cfg.headerCountLimit) break;
      const value = isSensitiveName(name) ? '[REDACTED]' : String(obj[name]).slice(0, cfg.headerValueLimit);
      out[name] = value;
      kept++;
    }
    return { names: names.slice(0, cfg.headerCountLimit), map: out };
  }

  function previewBody(text, bytes) {
    if (!text) return '';
    if (isSensitiveText(text)) return '[REDACTED body ' + bytes + 'B]';
    const limit = Math.min(maxBodyBytes, 512);
    return text.length > limit ? text.slice(0, limit) + '...(truncated)' : text;
  }

  function describe(input, init, kind) {
    const initObj = init || {};
    const isReq = input && typeof input === 'object' && typeof input.url === 'string';
    const rawUrl = typeof input === 'string' ? input : (isReq ? input.url : String(input));
    const u = safeUrl(rawUrl);
    const method = String(initObj.method || (isReq && input.method) || 'GET').toUpperCase();
    const rawHeaders = initObj.headers !== undefined ? initObj.headers : (isReq ? input.headers : null);
    const headers = cleanHeaders(rawHeaders);
    const bi = bodyInfo(initObj.body);
    return {
      kind,
      method,
      url: u.url.length > 300 ? u.url.slice(0, 300) + '...' : u.url,
      host: u.host,
      header_names: headers.names,
      headers: headers.map,
      body_bytes: bi.bytes,
      body_preview: previewBody(bi.text, bi.bytes),
    };
  }

  // record 不允许抛。
  // 审计是旁路：它写不进去最多丢一条记录，绝不能反过来改变请求的命运。
  // 曾经这里直接调 emit，emit 一抛，调用栈就在「判定完成、还没抛拦截错误」之间炸开 ——
  // 拦截动作本身发生了，但抛出去的是审计故障，调用方看到的错误码完全不对。
  // 那条路径正是「审计失败 == 放行」的来源，所以修在这里，一处封死。
  function record(rec, phase, extra) {
    try {
      const d = {
        mode,
        kind: rec.kind,
        method: rec.method,
        url: rec.url,
        host: rec.host,
        header_names: rec.header_names,
        headers: rec.headers,
        body_bytes: rec.body_bytes,
      };
      if (rec.body_preview) d.body_preview = rec.body_preview;
      if (extra) { for (const k of Object.keys(extra)) d[k] = extra[k]; }
      // method 可能为空：net.connect 没有 HTTP 谓词，凭空补一个会把审计写成「 tcp://...」
      // 这种带前导空格的属性名。空就整段省掉，让 property 始终是「谓词 目标」或「目标」。
      const property = rec.method ? rec.method + ' ' + rec.url : rec.url;
      emit(rec.kind, property, phase, extra && extra.blocked ? 'blocked' : 'observed', d);
      return true;
    } catch (e) {
      try { log('[net] record failed: ' + ((e && e.message) || e)); } catch (_) {}
      return false;
    }
  }

  // 上限按「fetch + XHR + 原生」总量算。只看 stats.requests 的话，一个全程用 node:net 的
  // 样本永远不会触顶，trace 会被它一个人写满。
  function shouldRecord() {
    if (stats.requests + stats.nativeRequests > maxRequests) { stats.truncated = true; return false; }
    return true;
  }

  function bumpHost(host) {
    if (host && !hostSet.has(host)) { hostSet.add(host); stats.hosts.push(host); }
  }

  function synthBodyFor(method, status) {
    if (method === 'HEAD') return null;
    if (status === 204 || status === 205 || status === 304) return null;
    return cfg.syntheticBody;
  }

  function makeSyntheticResponse(rec) {
    const status = Number(cfg.syntheticStatus) || 200;
    const headers = new Headers();
    headers.set('content-type', 'application/json');
    headers.set('x-jrl-net', 'synthesized');
    headers.set('x-jrl-net-mode', mode);
    return new Response(synthBodyFor(rec.method, status), { status, statusText: 'OK', headers });
  }

  // ---------------- fetch ----------------
  async function hookedFetch(input, init) {
    const rec = describe(input, init, 'fetch');
    const started = Date.now();
    const decision = decideFor(rec.host);
    const allowed = decision.action === 'allow';
    const willRecord = shouldRecord();
    stats.requests++;
    bumpHost(rec.host);

    if (willRecord) {
      record(rec, 'network_request', { transport: allowed ? 'pending' : 'denied', allowed });
      log('[net] ' + rec.method + ' ' + rec.url + '  mode=' + mode + ' host=' + (rec.host || '-') +
        ' body=' + rec.body_bytes + 'B');
    }

    if (!allowed) {
      const at = Date.now();
      stats.blocked++;
      // 审计先行，且必须「先于抛错完成」。
      // 内层 try 的原因是：审计链自己出错时不能把拦截吞掉 —— 那是把安全动作
      // 变成了放行的借口。审计失败最多丢一条记录，拦截必须照常发生。
      try {
        if (willRecord) {
          record(rec, 'network_response', auditBlocked(rec, at, {
            mode, reason: decision.reason, durationMs: at - started,
          }));
        }
        log('[net] BLOCKED ' + rec.method + ' ' + rec.url + '  (' + decision.reason + ')');
      } catch (auditErr) {
        try { log('[net] audit failed for blocked request: ' + ((auditErr && auditErr.message) || auditErr)); } catch (_) {}
      }
      // 直接 throw 在 async 函数里就等于返回 rejected promise，调用方拿到的是 Error，
      // 而不是 undefined —— 后者会让上游 await 出一个空值，把真正的原因彻底掩盖掉。
      throw buildBlockError(rec, at, decision.reason);
    }

    if (cfg.passthrough === true && originalFetch) {
      try {
        const res = await originalFetch.call(globalThis, input, init);
        stats.passedThrough++;
        if (willRecord) record(rec, 'network_response', { transport: 'passthrough', status_code: res.status, duration_ms: Date.now() - started });
        return res;
      } catch (e) {
        stats.errors++;
        if (willRecord) record(rec, 'network_response', { transport: 'passthrough', status_code: 0, error: (e && e.code) || 'NETWORK_ERROR', duration_ms: Date.now() - started });
        throw e;
      }
    }

    const res = makeSyntheticResponse(rec);
    stats.synthesized++;
    if (willRecord) record(rec, 'network_response', { transport: 'synthetic', status_code: res.status, duration_ms: Date.now() - started });
    log('[net] ' + rec.method + ' ' + rec.url + '  -> synthesized ' + res.status + ' (not sent)');
    return res;
  }

  // ---------------- XMLHttpRequest ----------------
  function makeXHRClass() {
    return class XMLHttpRequest {
      constructor() {
        this.readyState = 0;
        this.status = 0;
        this.statusText = '';
        this.responseText = '';
        this.response = '';
        this.responseType = '';
        this.responseURL = '';
        this.timeout = 0;
        this.withCredentials = false;
        this.onreadystatechange = null;
        this.onload = null;
        this.onerror = null;
        this.onloadend = null;
        this.onabort = null;
        this.onprogress = null;
        this.upload = { addEventListener() {}, removeEventListener() {} };
        this._listeners = Object.create(null);
        this._headers = {};
        this._method = 'GET';
        this._url = '';
        this._sent = false;
        this._aborted = false;
        this._respHeaders = '';
        this._respMap = Object.create(null);
      }

      addEventListener(type, fn) {
        if (typeof fn !== 'function') return;
        const list = this._listeners[type] || (this._listeners[type] = []);
        list.push(fn);
      }

      removeEventListener(type, fn) {
        const list = this._listeners[type];
        if (!list) return;
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      }

      _fire(type) {
        const ev = { type, target: this, currentTarget: this, loaded: 0, total: 0, lengthComputable: false };
        const handler = this['on' + type];
        if (typeof handler === 'function') {
          try { handler.call(this, ev); } catch (e) { log('[net] xhr on' + type + ' threw: ' + ((e && e.message) || e)); }
        }
        const list = (this._listeners[type] || []).slice();
        for (const fn of list) {
          try { fn.call(this, ev); } catch (e) { log('[net] xhr listener threw: ' + ((e && e.message) || e)); }
        }
      }

      _setReadyState(n) {
        if (this.readyState === n) return;
        this.readyState = n;
        this._fire('readystatechange');
      }

      open(method, url) {
        this._method = String(method || 'GET').toUpperCase();
        this._url = String(url);
        this._sent = false;
        this._setReadyState(1);
      }

      setRequestHeader(k, v) { this._headers[String(k)] = String(v); }

      getAllResponseHeaders() { return this._respHeaders; }

      getResponseHeader(name) {
        const v = this._respMap[String(name).toLowerCase()];
        return v === undefined ? null : v;
      }

      overrideMimeType() {}

      abort() {
        this._aborted = true;
        if (!this._sent) return;
        this.status = 0;
        this._setReadyState(4);
        this._fire('abort');
        this._fire('loadend');
      }

      send(body) {
        if (this._sent) return;
        this._sent = true;
        const rec = describe({ url: this._url, method: this._method, headers: this._headers }, { body }, 'XMLHttpRequest');
        const started = Date.now();
        const decision = decideFor(rec.host);
        const allowed = decision.action === 'allow';
        const willRecord = shouldRecord();
        stats.requests++;
        bumpHost(rec.host);

        if (willRecord) {
          record(rec, 'network_request', { transport: allowed ? 'pending' : 'denied', allowed });
          log('[net] XHR ' + rec.method + ' ' + rec.url + '  mode=' + mode + ' host=' + (rec.host || '-') +
            ' body=' + rec.body_bytes + 'B');
        }

        const finish = () => {
          if (this._aborted) return;
          if (!allowed) {
            const at = Date.now();
            stats.blocked++;
            // 审计必须在 error 事件之前落地。原因：样本的 onerror 回调一跑，
            // 它的错误分支可能立刻结束进程或再发别的请求，那时再补审计就已经乱了序。
            // 内层 try 同理 —— 审计坏了不能导致这条请求被当成放行。
            try {
              if (willRecord) {
                record(rec, 'network_response', auditBlocked(rec, at, {
                  mode, reason: decision.reason, durationMs: at - started,
                }));
              }
              log('[net] BLOCKED XHR ' + this._method + ' ' + this._url + '  (' + decision.reason + ')');
            } catch (auditErr) {
              try { log('[net] audit failed for blocked XHR: ' + ((auditErr && auditErr.message) || auditErr)); } catch (_) {}
            }
            this.status = 0;
            this.statusText = '';
            this._setReadyState(4);
            this._blockedError = buildBlockError(rec, at, decision.reason);
            this._fire('error');
            this._fire('loadend');
            return;
          }
          const status = Number(cfg.syntheticStatus) || 200;
          const text = synthBodyFor(this._method, status) || '';
          this.status = status;
          this.statusText = 'OK';
          this.responseURL = rec.url;
          this._respMap['content-type'] = 'application/json';
          this._respMap['x-jrl-net'] = 'synthesized';
          this._respHeaders = 'content-type: application/json\r\nx-jrl-net: synthesized\r\n';
          stats.synthesized++;
          if (willRecord) record(rec, 'network_response', { transport: 'synthetic', status_code: status, duration_ms: Date.now() - started });
          this._setReadyState(2);
          this._setReadyState(3);
          this.responseText = text;
          if (this.responseType === 'json') {
            try { this.response = JSON.parse(text); } catch (_) { this.response = null; }
          } else {
            this.response = text;
          }
          this._setReadyState(4);
          log('[net] XHR ' + this._method + ' ' + this._url + '  -> synthesized ' + status + ' (not sent)');
          this._fire('load');
          this._fire('loadend');
        };
        setTimeout(finish, 0);
      }
    };
  }

  // XHR 钩子只在环境本来就有 XMLHttpRequest 时挂。
  // 原生 Node 没有这个对象；凭空造一个挂上去会让样本误判自己的能力 —— 它一旦调用，
  // 走的是我们的合成实现，得到的响应、时序、错误码全是假的，而样本与读者都无从分辨。
  // 观测的前提是「不改变被测对象能看见的世界」，所以这里宁可不挂。
  // 需要 XHR 观测时，由调用方先注入 polyfill，我们再包一层。
  const XHRClass = hadXHR ? makeXHRClass() : null;

  Object.defineProperty(globalThis, 'fetch', { value: hookedFetch, configurable: true, writable: true, enumerable: true });
  if (hadXHR) {
    Object.defineProperty(globalThis, 'XMLHttpRequest', { value: XHRClass, configurable: true, writable: true, enumerable: true });
  }

  // 让 window.fetch / window.XMLHttpRequest 也能取到（env-core 的白名单里没有这两个名字，
  // 所以用叠层 Proxy 直通，不改 env-core 的版本定义）。
  const extraWindow = { fetch: hookedFetch };
  if (hadXHR) extraWindow.XMLHttpRequest = XHRClass;
  const windowRef = globalThis.window;
  if (windowRef) {
    const layered = layerWith(windowRef, extraWindow);
    try { Object.defineProperty(globalThis, 'window', { value: layered, configurable: true, writable: true, enumerable: true }); } catch (_) {}
    try { Object.defineProperty(globalThis, 'self', { value: layered, configurable: true, writable: true, enumerable: true }); } catch (_) {}
  }

  // ---------------- 原生模块出口 ----------------
  // 挂的时机必须在 fetch / XHR 装好之后：http 的 hook 内部会调到 socket.connect，
  // 那时 quiet 计数必须已经在起作用（它闭包在 installNativeHooks 里，与这里无关），
  // 而 fetch 的 hook 与原生层共享同一个 guardNative，顺序反过来只是让首个判定晚一步。
  // cfg.native 取值：true / 数组（只挂列出的协议）/ false（不挂）。默认全挂。
  const nativeWanted = cfg.native === false
    ? []
    : (Array.isArray(cfg.native) ? cfg.native.map(String) : NATIVE_PROTOCOLS);
  let native = { installed: false, hooked: {}, uninstall() {} };
  if (nativeWanted.length) {
    try {
      native = installNativeHooks({ guard: guardNative, log, protocols: nativeWanted });
    } catch (e) {
      // 原生层装不上不该让整个沙箱起不来 —— 观测退化，但样本还能跑。
      try { log('[net] native hooks failed: ' + ((e && e.message) || e)); } catch (_) {}
    }
    for (const k of Object.keys(native.hooked || {})) stats.nativeHooked[k] = native.hooked[k] === true;
  }

  return {
    installed: true,
    mode,
    stats,
    uninstall() {
      try { native.uninstall(); } catch (_) {}
      try {
        if (hadFetch) globalThis.fetch = originalFetch; else delete globalThis.fetch;
      } catch (_) {}
      try {
        if (hadXHR) globalThis.XMLHttpRequest = originalXHR; else delete globalThis.XMLHttpRequest;
      } catch (_) {}
      if (restoreNativePerformance) {
        try {
          Object.defineProperty(globalThis, 'performance', {
            value: originalPerformance, configurable: true, writable: true, enumerable: true,
          });
        } catch (_) {}
      }
      if (windowRef) {
        try { Object.defineProperty(globalThis, 'window', { value: windowRef, configurable: true, writable: true, enumerable: true }); } catch (_) {}
        try { Object.defineProperty(globalThis, 'self', { value: windowRef, configurable: true, writable: true, enumerable: true }); } catch (_) {}
      }
    },
  };
}

function emptyStats(mode) {
  // 形状必须与真实 stats 一致：报告方按同一套字段读，缺字段会让 off 模式看起来像「没采到」
  // 而不是「本来就没开」。
  return {
    mode, passthrough: false, requests: 0, blocked: 0, synthesized: 0, passedThrough: 0,
    errors: 0, truncated: false, xhrHooked: false,
    nativeRequests: 0, nativeBlocked: 0, nativeHooked: {},
    hosts: [],
  };
}
