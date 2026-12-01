// Proxy Observer：在目标 globalThis 上构建可观测对象树，
// 拦截属性读/写与函数调用，产出一条条 trace 事件。

import { getEnvironment, defaultValueFor } from "../../env-core/src/index.mjs";

// performance 是个例外：它背后有一个真实实现，而 undici 在响应结束时一定会调
// performance.markResourceTiming()。用纯假对象顶替它，任何真 fetch 都会崩在
// TypeError: markResourceTiming is not a function —— 崩在 undici 内部，看起来像
// 样本的问题。所以 performance 节点包在原生对象外层：白名单成员照旧记录，
// 白名单外的成员转发给原生实现。
const NATIVE_PERFORMANCE = (typeof globalThis !== 'undefined' && globalThis.performance) || null;

export function createObserver(opts) {
  const {
    envVersion = 'v2',
    onEvent = () => {},
    category = envVersion,
    sensitiveKeys = [],
  } = opts || {};

  const env = getEnvironment(envVersion);
  let nextEventId = 0;

  /**
   * 认不出的调用方一律记成这个，而不是空着。
   * 空着的话，"没有 caller" 与 "观测方不想说" 长得一样，读 trace 的人分不清是缺数据还是已表态。
   */
  const UNKNOWN_CALLER = 'unattributed';

  // 调用归属的启发式标记。装了我们的 globalThis 垫片（或 net observer 在 passthrough 下
  // 临时换成原生对象）时，这些帧里的读就不是样本在读 —— 是垫片内建语义在读。
  // 别把它写成"我们自己的代码"，那是假的：真正代表性的是「不是样本直接读的」。
  const SHIM_PATTERNS = [/[\\/]proxy-observer[\\/]/, /[\\/]net-observer[\\/]/];

  // 预装帧：observer 构造完成、样本 import 之前，globalThis 上本来就有的对象与方法。
  // 有了它，"样本没写 navigator.userAgent，但事件说记录了 navigator.userAgent" 才能被判出来：
  // 那是垫片初始化时自己读的，不是样本读到。
  const preexisting = new Map();
  function snapshotPreexisting() {
    for (const target of env.objects) {
      let obj = null;
      try { obj = globalThis[target]; } catch { obj = null; }
      if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) continue;
      const props = new Set();
      for (const p of (env.props[target] || [])) {
        try { if (p in obj) props.add(p); } catch { /* 不可探测的宿主属性跳过 */ }
      }
      if (props.size) preexisting.set(target, props);
    }
  }

  function parseFrame(text) {
    // 形如 "    at Object.<anonymous> (D:\\path\\file.mjs:12:9)" 或 "    at fn (file:12:9)"。
    // 只取文件基名 + 括号里的函数名，路径与行列号不进事件：事件会落盘，行号随重构漂移。
    const trimmed = String(text || '').trim();
    if (!trimmed) return null;
    const where = trimmed.replace(/^at\s+/, '');
    const paren = where.match(/^(.*?)\s*\((.*)\)$/);
    const fnPart = paren ? paren[1] : '';
    const loc = paren ? paren[2] : where;
    const m = loc.match(/([^\\/]+?)(?::\d+){1,2}$/);
    const file = m ? m[1] : loc;
    const fn = String(fnPart || '').replace(/^(async\s+|new\s+)/, '').trim();
    if (!file) return null;
    return fn && fn !== '<anonymous>' ? file + '@' + fn : file;
  }

  /**
   * 取出这条事件的调用方。
   *
   * 事件是同步发出的 —— 从陷阱到 emit 之间只隔几层自己的函数（emit / 包装函数 / 陷阱），
   * 栈里第一个「不在本文件里」的帧就是真正读这个属性的代码。取错只会取到垫片自己，
   * 而那正是要避免的答案，所以不按固定层数取。
   */
  function captureCaller() {
    const stack = String(new Error().stack || '');
    const frames = stack.split('\n').slice(1);
    // 整条栈都是垫片自己的帧时（net observer 内部发出的请求就是这样），
    // 记 'shim:<file>' 而不是 unattributed：那仍是可核对的归属，只是读的人该知道
    // 这条不是样本主动发起的。unattributed 留给真的认不出的情况。
    let innermostShim = null;
    for (const frame of frames) {
      if (!frame.trim().startsWith('at ')) continue;
      if (SHIM_PATTERNS.some((re) => re.test(frame))) {
        const parsedShim = parseFrame(frame);
        if (!innermostShim && parsedShim) innermostShim = parsedShim.split('@')[0];
        continue;
      }
      const parsed = parseFrame(frame);
      if (parsed) return parsed;
    }
    return innermostShim ? 'shim:' + innermostShim : UNKNOWN_CALLER;
  }

  function emit(target, property, type, status, details) {
    const event = {
      event_id: nextEventId++,
      timestamp: Date.now(),
      category,
      target,
      property,
      type,
      status,
      caller: captureCaller(),
      details: details || {},
    };
    onEvent(event);
    return event;
  }

  function isSensitive(v) {
    if (!sensitiveKeys.length) return false;
    const s = String(v);
    return sensitiveKeys.some((k) => s.toLowerCase().includes(k));
  }

  // 判断某对象的某属性是否为白名单成员。
  function knownProp(target, property) {
    const list = (env.props[target] || []);
    return list.includes(property);
  }

  // 构建一个对象节点（目标名 + 白名单属性）。
  function buildNode(target) {
    const props = env.props[target] || [];
    const backing = target === 'performance' ? NATIVE_PERFORMANCE : null;
    const holder = {};
    const node = new Proxy(holder, {
      get(t, property, receiver) {
        if (typeof property !== 'string') return Reflect.get(t, property, receiver);
        if (property === 'toString' || property === Symbol.toStringTag) {
          return () => '[object ' + target + ']';
        }
        // 有原生实现可转发时先走它：记录照旧，返回值是真的。
        // 只在真的存在这个成员时才转发 —— 否则「白名单外一律 missing」的语义就没了。
        if (backing && !(property in t) && property in backing) {
          const native = backing[property];
          emit(target, property, 'property_read', 'observed', {
            value: typeof native === 'function' ? 'fn()' : native,
            hint: 'native passthrough',
          });
          return typeof native === 'function' ? native.bind(backing) : native;
        }
        if (!knownProp(target, property)) {
          emit(target, property, 'property_read', 'missing', { hint: 'not in env whitelist' });
          return undefined;
        }
        if (!(property in t)) {
          const dv = defaultValueFor(target, property);
          if (typeof dv === 'function') {
            emit(target, property, 'function_call', 'observed', { value: 'fn()' });
            t[property] = function (...args) {
              emit(target, property, 'function_call', 'observed', { args: args.map(String) });
              return dv.apply(this, args);
            };
            return t[property];
          }
          // 白名单里有、但 env-core 没给值（dv === undefined）时绝不能记 observed：
          // summary.missing_apis 靠 status === 'missing' 过滤，记成 observed 等于告诉
          // 调用方「这个 API 已补」，补环境建议会少算一条，而且报告里看不出来。
          if (dv === undefined) {
            emit(target, property, 'property_read', 'missing', { hint: 'whitelisted but no default value' });
            return undefined;
          }
          emit(target, property, 'property_read', 'observed', { value: isSensitive(dv) ? '[REDACTED]' : dv });
          t[property] = dv;
          return dv;
        }
        const v = t[property];
        if (v === undefined) {
          emit(target, property, 'property_read', 'missing', { hint: 'value is undefined' });
          return undefined;
        }
        emit(target, property, 'property_read', 'observed', { value: isSensitive(v) ? '[REDACTED]' : typeof v });
        return v;
      },
      set(t, property, value) {
        if (typeof property === 'string') {
          emit(target, property, 'property_write', 'observed', { value: isSensitive(value) ? '[REDACTED]' : typeof value });
        }
        t[property] = value;
        return true;
      },
    });
    return node;
  }

  // 组装根对象：window 自我引用 + 各顶层对象。
  const scope = {};
  for (const obj of env.objects) scope[obj] = buildNode(obj);
  // window/self 互为别名
  if (scope.window && scope.self) {
    scope.self = scope.window;
  }

  return {
    scope,          // 顶层对象表
    // Node 22 的 globalThis 上 navigator 等是只读 getter，
    // Object.assign 会触发 setter 失败，须用 defineProperty 覆盖。
    globalThisPatch: () => {
      // 覆盖之前、样本 import 之前：此刻 globalThis 上还是宿主原物。
      // 记一次就够了，逐条 event 都带会把事件量翻倍却不多给任何信息。
      snapshotPreexisting();
      if (preexisting.size) {
        const entries = [];
        for (const [target, props] of preexisting) for (const p of props) entries.push(target + '.' + p);
        emit('globalThis', 'preexisting', 'environment_check', 'observed', {
          entries: entries.slice(0, 20),
          count: entries.length,
          truncated: entries.length > 20,
          hint: 'host already provides these; the mock shadows the real value',
        });
      }
      for (const k of Object.keys(scope)) {
        try { Object.defineProperty(globalThis, k, { value: scope[k], configurable: true, writable: true, enumerable: true }); }
        catch (e) { /* 不可覆盖的宿主属性跳过 */ }
      }
      return scope;
    },
    emit,
    nextEventId: () => nextEventId,
  };
}

