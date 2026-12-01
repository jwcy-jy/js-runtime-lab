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

  function emit(target, property, type, status, details) {
    const event = {
      event_id: nextEventId++,
      timestamp: Date.now(),
      category,
      target,
      property,
      type,
      status,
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

