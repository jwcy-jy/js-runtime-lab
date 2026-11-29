// block 拦截的契约测试（P3 / v1.2.0）
//
// 这些用例只钉「拦截发生时到底发生了什么」，不重复测观测路径。
// 四条契约：
//   1. 拒绝必须是 rejected promise，不能是 undefined —— 否则调用方 await 出空值，
//      真正的原因（被策略拦下）会被下游的 TypeError 掩盖掉。
//   2. 审计事件必须先于抛错落地，且带 action: 'blocked'。
//   3. 审计链自己坏掉时，拦截仍须发生 —— 审计失败不等于放行。
//   4. 判定规则只有一份（policy.mjs），fetch 与 XHR 走同一条。

import { test } from 'node:test';
import assert from 'node:assert';
import { installNetObserver } from '../../packages/net-observer/src/index.mjs';
import { decide, normalizeHosts, isHostAllowed, BLOCK_CODE } from '../../packages/net-observer/src/policy.mjs';

function harness(config, opts) {
  const o = opts || {};
  const events = [];
  const net = installNetObserver({
    emit: (target, property, type, status, details) => {
      events.push({ target, property, type, status, details });
      if (o.onEmit) o.onEmit(events.length);
    },
    config,
    log: () => {},
  });
  return { net, events };
}

class XhrPolyfill {
  constructor() { throw new Error('polyfill stub: should have been wrapped'); }
}

function withXhrPolyfill() {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'XMLHttpRequest');
  const prev = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = XhrPolyfill;
  return () => { if (had) globalThis.XMLHttpRequest = prev; else delete globalThis.XMLHttpRequest; };
}

// ---------------- policy 层：纯函数，不碰环境 ----------------

test('policy: normalizeHosts 去空格转小写丢空项', () => {
  assert.deepEqual(normalizeHosts(['  Example.COM ', '', null, 'a.b']), ['example.com', 'a.b']);
  assert.deepEqual(normalizeHosts('x.com, Y.COM'), ['x.com', 'y.com']);
  assert.deepEqual(normalizeHosts(undefined), []);
});

test('policy: decide 的三种拒绝原因与放行原因', () => {
  assert.equal(decide({ mode: 'observe', host: 'a.com', allowHosts: [] }).action, 'allow');
  assert.equal(decide({ mode: 'observe', host: 'a.com', allowHosts: [] }).reason, 'mode_not_block');

  const empty = decide({ mode: 'block', host: 'a.com', allowHosts: [] });
  assert.equal(empty.action, 'deny');
  assert.equal(empty.reason, 'allowlist_empty', '空白名单 = 全拒，不是全放');

  const listed = decide({ mode: 'block', host: 'api.a.com', allowHosts: normalizeHosts(['a.com']) });
  assert.equal(listed.action, 'allow');
  assert.equal(listed.reason, 'host_allowlisted');

  const other = decide({ mode: 'block', host: 'evil.test', allowHosts: normalizeHosts(['a.com']) });
  assert.equal(other.action, 'deny');
  assert.equal(other.reason, 'host_not_allowlisted');
});

test('policy: 子域匹配只看后缀边界，不误伤近似域名', () => {
  const allow = normalizeHosts(['example.com']);
  assert.equal(isHostAllowed('example.com', allow), true);
  assert.equal(isHostAllowed('api.example.com', allow), true);
  assert.equal(isHostAllowed('example.com:8443', allow), true);
  assert.equal(isHostAllowed('notexample.com', allow), false, '后缀相像但不是子域');
  assert.equal(isHostAllowed('example.com.evil.test', allow), false);
});

// ---------------- fetch：拒绝语义 ----------------

test('block: fetch 拒绝时返回 rejected promise，不是 undefined', async () => {
  const h = harness({ mode: 'block', allowHosts: ['ok.test'], sensitiveKeys: [] });
  try {
    const p = fetch('https://evil.test/collect');
    assert.ok(p && typeof p.then === 'function', '必须返回 promise，调用方才能 await');

    let err = null;
    try { await p; } catch (e) { err = e; }
    assert.ok(err, '必须 reject');
    assert.equal(err.code, BLOCK_CODE);
    assert.equal(err.host, 'evil.test');
    assert.ok(typeof err.at === 'number' && err.at > 0, '错误上要带拦截时刻');
    assert.ok(err.cause && String(err.cause.message).indexOf('allowHosts') >= 0);
  } finally { h.net.uninstall(); }
});

test('block: 审计先于抛错落地，且带 action=blocked', async () => {
  let sawAuditAtThrow = -1;
  let throwIndex = 0;
  const h = harness(
    { mode: 'block', allowHosts: ['ok.test'], sensitiveKeys: [] },
    { onEmit: (n) => { throwIndex = n; } },
  );
  try {
    try { await fetch('https://blocked.test/x'); } catch (_) { sawAuditAtThrow = throwIndex; }
    assert.ok(sawAuditAtThrow >= 2, '抛错前应已 emit 至少两条（request + response），实际 ' + sawAuditAtThrow);

    const denied = h.events.filter((e) => e.details && e.details.action === 'blocked');
    assert.equal(denied.length, 1, '恰好一条拦截审计');
    const d = denied[0].details;
    assert.equal(d.action, 'blocked');
    assert.equal(d.host, 'blocked.test');
    assert.equal(d.transport, 'denied');
    assert.equal(d.blocked, true);
    assert.equal(d.status_code, 0);
    assert.equal(d.reason, 'host_not_allowlisted');
    assert.ok(typeof d.at === 'number' && d.at > 0, '审计自带 at，不依赖 emit 隐式补时间戳');
    assert.equal(denied[0].status, 'blocked');
  } finally { h.net.uninstall(); }
});

test('block: 审计链抛错时拦截仍然发生（审计失败 != 放行）', async () => {
  const net = installNetObserver({
    config: { mode: 'block', allowHosts: ['ok.test'], sensitiveKeys: [] },
    emit: () => { throw new Error('audit backend down'); },
    log: () => {},
  });
  try {
    let err = null;
    try { await fetch('https://evil.test/'); } catch (e) { err = e; }
    assert.ok(err, '审计炸了也必须 reject');
    assert.equal(err.code, BLOCK_CODE);
    assert.equal(net.stats.blocked, 1);
  } finally { net.uninstall(); }
});

test('block: 白名单内仍合成响应，不受拦截影响', async () => {
  const h = harness({ mode: 'block', allowHosts: ['ok.test'], sensitiveKeys: [] });
  try {
    const res = await fetch('https://ok.test/v1/data');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-jrl-net'), 'synthesized');
    await res.text();
    assert.equal(h.net.stats.blocked, 0);
    assert.equal(h.events.filter((e) => e.details && e.details.action === 'blocked').length, 0);
  } finally { h.net.uninstall(); }
});

// ---------------- XHR：同一套判定 ----------------

test('block: XHR 在 open/send 阶段触发 error 事件，并挂上可读的错误', async () => {
  const restore = withXhrPolyfill();
  const h = harness({ mode: 'block', allowHosts: ['ok.test'], sensitiveKeys: [] });
  try {
    const result = await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      const states = [];
      xhr.onreadystatechange = () => states.push(xhr.readyState);
      xhr.onload = () => resolve({ kind: 'load', states });
      xhr.onerror = () => resolve({ kind: 'error', states, status: xhr.status, err: xhr._blockedError });
      xhr.open('GET', 'https://evil.test/xhr');
      xhr.send();
    });
    assert.equal(result.kind, 'error', '被拦截应走 error 而不是 load');
    assert.deepEqual(result.states, [1, 4]);
    assert.equal(result.status, 0);
    assert.ok(result.err, 'XHR 上要留一份可读错误，否则调用方只知道 error 不知原因');
    assert.equal(result.err.code, BLOCK_CODE);

    const denied = h.events.filter((e) => e.details && e.details.action === 'blocked');
    assert.equal(denied.length, 1);
    assert.equal(denied[0].details.host, 'evil.test');
    assert.equal(h.net.stats.blocked, 1);
  } finally { h.net.uninstall(); restore(); }
});

test('block: fetch 与 XHR 的判定来自同一份 policy（同目标同结论）', async () => {
  const restore = withXhrPolyfill();
  const h = harness({ mode: 'block', allowHosts: ['ok.test'], sensitiveKeys: [] });
  try {
    let fetchErr = null;
    try { await fetch('https://same.test/p'); } catch (e) { fetchErr = e; }

    const xhr = await new Promise((resolve) => {
      const x = new XMLHttpRequest();
      x.onerror = () => resolve(x);
      x.open('GET', 'https://same.test/p');
      x.send();
    });

    assert.equal(fetchErr.code, BLOCK_CODE);
    assert.equal(xhr._blockedError.code, BLOCK_CODE);
    assert.equal(fetchErr.host, xhr._blockedError.host, '两条路径解析出的 host 必须一致');
  } finally { h.net.uninstall(); restore(); }
});
