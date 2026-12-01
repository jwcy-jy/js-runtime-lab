import { test } from 'node:test';
import assert from 'node:assert';
import { createObserver } from '../../packages/proxy-observer/src/index.mjs';

function collect(envVersion) {
  const events = [];
  const observer = createObserver({ envVersion, onEvent: (e) => events.push(e) });
  return { observer, events };
}

test('observer: 白名单里有但没有默认值的属性记为 missing，不是 observed', () => {
  // navigator.platform / onLine 在白名单里，defaultValueFor 却返回 undefined。
  // 记成 observed 会让 summary.missing_apis 漏报，补环境建议少算。
  const { observer, events } = collect('v2');
  const v = observer.scope.navigator.platform;
  assert.equal(v, undefined);
  const ev = events.find((e) => e.target === 'navigator' && e.property === 'platform');
  assert.ok(ev, 'must emit an event');
  assert.equal(ev.status, 'missing');
});

test('observer: 有默认值的属性仍是 observed', () => {
  const { observer, events } = collect('v2');
  const ua = observer.scope.navigator.userAgent;
  assert.equal(typeof ua, 'string');
  const ev = events.find((e) => e.target === 'navigator' && e.property === 'userAgent');
  assert.equal(ev.status, 'observed');
  assert.equal(ev.details.value, ua);
});

test('observer: 不在白名单的属性记为 missing', () => {
  const { observer, events } = collect('v2');
  assert.equal(observer.scope.navigator.nonexistentThing, undefined);
  const ev = events.find((e) => e.property === 'nonexistentThing');
  assert.equal(ev.status, 'missing');
  assert.equal(ev.details.hint, 'not in env whitelist');
});

test('observer: 读两次不会把 missing 变成 observed', () => {
  const { observer, events } = collect('v2');
  observer.scope.navigator.onLine;
  observer.scope.navigator.onLine;
  const hits = events.filter((e) => e.target === 'navigator' && e.property === 'onLine');
  assert.equal(hits.length, 2);
  assert.ok(hits.every((e) => e.status === 'missing'));
});
test('observer: 事件带调用归属，且认得出是测试文件自己读的', () => {
  // D1：没有归属的事件，读 trace 的人分不清"样本主动探测"与"库内部调用"。
  const { observer, events } = collect('v2');
  observer.scope.navigator.userAgent;
  const ev = events.find((e) => e.target === 'navigator' && e.property === 'userAgent');
  assert.equal(typeof ev.caller, 'string');
  // 这条是测试文件自己读的，所以归属必须指回本文件 —— 指到 proxy-observer 自己
  // 就等于什么都没说（那份答案永远一样）。
  assert.ok(ev.caller.startsWith('proxy-observer.test.mjs'), 'unexpected caller: ' + ev.caller);
  assert.ok(!ev.caller.includes('proxy-observer/src'), 'caller must not be the shim itself: ' + ev.caller);
});

test('observer: caller 只留文件基名与函数名，不带路径与行列号', () => {
  // 事件会落盘。行号随重构漂移，写进去就是给未来的读者埋一颗过期子弹。
  const { observer, events } = collect('v2');
  observer.scope.navigator.userAgent;
  const ev = events.find((e) => e.target === 'navigator' && e.property === 'userAgent');
  assert.ok(!/[\\/]/.test(ev.caller), 'caller must not contain a path separator: ' + ev.caller);
  assert.ok(!/:d+/.test(ev.caller), 'caller must not contain a line number: ' + ev.caller);
});

test('observer: 样本 import 之前就读一次，用来区分宿主自带与垫片补的', () => {
  // 没有这一条，"样本没读 navigator，但 trace 里全是 navigator" 无法判读。
  const { observer, events } = collect('v2');
  observer.globalThisPatch();
  const ev = events.find((e) => e.target === 'globalThis' && e.property === 'preexisting');
  assert.ok(ev, 'preexisting snapshot must be recorded');
  assert.equal(ev.type, 'environment_check');
  assert.ok(Array.isArray(ev.details.entries));
  assert.ok(ev.details.entries.includes('navigator.userAgent'));
});

test('observer: performance 上原生存在的方法转发真实现，不返回 undefined', () => {
  // undici 在响应结束时会调 performance.markResourceTiming()。用纯假对象顶替
  // performance，任何真 fetch 都会崩在 TypeError: markResourceTiming is not a function，
  // 错误抛在 undici 内部，看起来像样本自己的问题。
  const { observer, events } = collect('v2');
  const fn = observer.scope.performance.markResourceTiming;
  assert.equal(typeof fn, 'function');
  const ev = events.find((e) => e.target === 'performance' && e.property === 'markResourceTiming');
  assert.ok(ev, 'forwarding must still be recorded');
  assert.equal(ev.status, 'observed');
  assert.equal(ev.details.hint, 'native passthrough');
});

test('observer: performance 上原生也没有的成员仍是 missing', () => {
  // 转发按「原生真的有这个成员」判定。原生没有的，仍走白名单外那条 missing，
  // 否则「白名单外一律 missing」的语义会被转发悄悄吃掉。
  const { observer, events } = collect('v2');
  assert.equal(observer.scope.performance.notARealThing, undefined);
  const ev = events.find((e) => e.property === 'notARealThing');
  assert.equal(ev.status, 'missing');
  assert.equal(ev.details.hint, 'not in env whitelist');
});
