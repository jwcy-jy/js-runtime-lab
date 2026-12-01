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
